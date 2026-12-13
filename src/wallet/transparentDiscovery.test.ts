import { describe, expect, it, vi } from 'vitest';

import type { ElectrumHistoryEntry, ElectrumUtxo } from '../network/electrum';
import type { TransparentSubscriptionSource } from '../services/transparentSubscriptions';
import { createNitoWalletCryptoTestDouble } from '../test/nitoWalletCryptoTestDouble';
import { deriveP2wpkhAddress, scanTransparentWallet } from './transparentScan';

const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const crypto = createNitoWalletCryptoTestDouble();
const digest = 'a'.repeat(64);
type Listener = Parameters<TransparentSubscriptionSource['subscribeAddressStatus']>[1];

const createReader = () => {
  const events = new Map<string, Listener>();
  const entries = new Map<string, ElectrumHistoryEntry>();
  const electrum = {
    connectionGeneration: 1,
    subscribeAddressStatus: vi.fn(async (address: string, listener: Listener) => {
      events.set(address, listener);
      return {
        status: entries.has(address) ? digest : null,
        unsubscribe: () => { events.delete(address); },
      };
    }),
    getAddressHistory: vi.fn(async (address: string): Promise<ElectrumHistoryEntry[]> => {
      const row = entries.get(address);
      return row ? [row] : [];
    }),
    getAddressUtxos: vi.fn(async (address: string): Promise<ElectrumUtxo[]> => {
      const row = entries.get(address);
      return row ? [{
        ...row,
        vout: 0,
        valueSats: 500,
        confirmations: row.height > 0 ? 1 : 0,
        isCoinbase: false,
      }] : [];
    }),
    getAddressBalance: vi.fn(async () => {
      throw new Error('Balance must be computed from UTXOs.');
    }),
    getTransactionHex: vi.fn(async () => `0100000001${'11'.repeat(32)}000000000100ffffffff0000000000`),
  };
  return { electrum, entries, events };
};

describe('subscription-first transparent discovery', () => {
  it('watches the entire fresh HD gap once without querying any empty address', async () => {
    const { electrum, events } = createReader();
    const snapshot = await scanTransparentWallet({ mnemonic, crypto, electrum });
    expect(snapshot.addresses).toHaveLength(160);
    expect(events.size).toBe(160);
    for (const accountKey of ['legacy', 'nested', 'bech32', 'taproot']) {
      for (const branch of ['external', 'internal']) {
        const rows = snapshot.addresses.filter((row) => row.accountKey === accountKey && row.branch === branch);
        expect(rows.map((row) => row.index)).toEqual(Array.from({ length: 20 }, (_, i) => i));
      }
    }
    await scanTransparentWallet({ mnemonic, crypto, electrum, previousSnapshot: snapshot });
    expect(electrum.subscribeAddressStatus).toHaveBeenCalledTimes(160);
    expect(electrum.getAddressHistory).not.toHaveBeenCalled();
    expect(electrum.getAddressBalance).not.toHaveBeenCalled();
    expect(electrum.getAddressUtxos).not.toHaveBeenCalled();
  }, 15_000);

  it('reconciles first receipt, RBF, confirmation, reorg and eviction on just the changed address', async () => {
    const { electrum, events, entries } = createReader();
    const other = (await deriveP2wpkhAddress(mnemonic, 'internal', 0, crypto)).address;
    entries.set(other, { address: other, height: 110, txid: 'f'.repeat(64) });
    const options = { mnemonic, crypto, electrum, gapLimit: 2, includeHistory: true };
    const initial = await scanTransparentWallet(options);
    const retained = initial.addresses.find((row) => row.address === other);
    const address = initial.addresses.find((row) =>
      row.accountKey === 'taproot' && row.branch === 'external' && row.index === 1,
    )!.address;
    let previousSnapshot = initial;
    const update = async (txid: string | null, height: number, status: string | null) => {
      if (txid) entries.set(address, { address, txid, height });
      else entries.delete(address);
      events.get(address)!(status, address);
      electrum.getAddressHistory.mockClear();
      electrum.getAddressUtxos.mockClear();
      previousSnapshot = await scanTransparentWallet({ ...options, previousSnapshot, onlyAddresses: [address] });
      expect(electrum.getAddressHistory.mock.calls).toEqual([[address]]);
      expect(electrum.getAddressUtxos.mock.calls).toEqual(txid ? [[address]] : []);
      expect(previousSnapshot.addresses.find((row) => row.address === other)).toBe(retained);
      expect(previousSnapshot.history.filter((row) => row.address === address)).toEqual(
        txid ? [{ address, txid, height }] : [],
      );
    };

    await update('1'.repeat(64), 0, digest);
    expect(previousSnapshot.addresses.length).toBe(initial.addresses.length + 2);
    expect(previousSnapshot.unconfirmedSats).toBe(500);
    await update('2'.repeat(64), -1, 'b'.repeat(64));
    expect(previousSnapshot.utxos.find((row) => row.address === address)?.txid).toBe('2'.repeat(64));
    await update('2'.repeat(64), 111, 'c'.repeat(64));
    expect(previousSnapshot.spendableSats).toBe(1_000);
    await update('2'.repeat(64), 0, digest);
    expect(previousSnapshot.unconfirmedSats).toBe(500);
    expect(previousSnapshot.confirmedSats).toBe(500);
    await update(null, 0, null);
    expect(previousSnapshot.balanceSats).toBe(500);
    await update(null, 0, null);
    expect(events.has(address)).toBe(true);
    expect(events.size).toBe(previousSnapshot.addresses.length);
  });

  it('reconciles previously used, fully spent quick-cache rows even on a fresh null subscription', async () => {
    const { electrum, entries } = createReader();
    const { address } = await deriveP2wpkhAddress(mnemonic, 'external', 0, crypto);
    const entry = { address, txid: 'd'.repeat(64), height: 15 };
    entries.set(address, entry);
    electrum.getAddressUtxos.mockResolvedValue([]);
    const previousSnapshot = await scanTransparentWallet({ mnemonic, crypto, electrum, gapLimit: 1 });
    expect(previousSnapshot.usedAddresses).toHaveLength(1);
    expect(previousSnapshot.history).toEqual([]);
    const next = createReader();
    next.electrum.getAddressHistory.mockResolvedValue([entry]);
    next.electrum.getAddressUtxos.mockResolvedValue([]);
    const snapshot = await scanTransparentWallet({
      mnemonic, crypto, electrum: next.electrum, gapLimit: 1, previousSnapshot, includeHistory: true,
    });
    expect(next.electrum.getAddressHistory.mock.calls).toEqual([[address]]);
    expect(snapshot.history).toEqual([entry]);
    expect(snapshot.usedAddresses).toHaveLength(1);
  });

  it('keeps a sparse index 40 subscribed without treating it as contiguous HD coverage', async () => {
    const { electrum, entries, events } = createReader();
    const recovered = await deriveP2wpkhAddress(mnemonic, 'external', 40, crypto);
    const initial = await scanTransparentWallet({ mnemonic, crypto, electrum, gapLimit: 2 });
    const sparse = {
      ...initial,
      addresses: [{ ...initial.addresses[0]!, ...recovered }],
    };
    const previousSnapshot = await scanTransparentWallet({ mnemonic, crypto, electrum, gapLimit: 2, previousSnapshot: sparse });
    expect(previousSnapshot.addresses).toHaveLength(17);
    expect(events.has(recovered.address)).toBe(true);
    expect(previousSnapshot.addresses.filter((row) =>
      row.accountKey === 'bech32' && row.branch === 'external',
    ).map((row) => row.index)).toEqual([0, 1, 40]);

    const entry = { address: recovered.address, txid: '4'.repeat(64), height: 404 };
    entries.set(recovered.address, entry);
    events.get(recovered.address)!(digest, recovered.address);
    const refreshed = await scanTransparentWallet({
      mnemonic, crypto, electrum, previousSnapshot, gapLimit: 2, onlyAddresses: [recovered.address],
    });
    expect(refreshed.history).toEqual([entry]);
    expect(refreshed.spendableSats).toBe(500);
    expect(electrum.getAddressHistory.mock.calls).toEqual([[recovered.address]]);
    expect(refreshed.addresses.filter((row) =>
      row.accountKey === 'bech32' && row.branch === 'external',
    ).map((row) => row.index)).toEqual(Array.from({ length: 43 }, (_, i) => i));
    expect(events.size).toBe(refreshed.addresses.length);
  });

  it('keeps discovering past sparse quick-cache activity even after a reorg clears it', async () => {
    const { electrum, entries, events } = createReader();
    const prior = await deriveP2wpkhAddress(mnemonic, 'external', 40, crypto);
    const following = await deriveP2wpkhAddress(mnemonic, 'external', 41, crypto);
    const initial = await scanTransparentWallet({ mnemonic, crypto, electrum, gapLimit: 1 });
    const sparse = {
      ...initial,
      addresses: [{ ...initial.addresses[0]!, ...prior, used: true, history: [] }],
    };
    const entry = { address: following.address, txid: '5'.repeat(64), height: 150 };
    entries.set(following.address, entry);
    const recovered = await scanTransparentWallet({
      mnemonic, crypto, electrum, previousSnapshot: sparse, includeHistory: true,
    });
    const branch = recovered.addresses.filter((row) => row.accountKey === 'bech32' && row.branch === 'external');
    expect(branch.map((row) => row.index)).toEqual(Array.from({ length: 62 }, (_, i) => i));
    expect(branch[40]?.used).toBe(false);
    expect(branch[41]?.used).toBe(true);
    expect(recovered.history).toEqual([entry]);
    expect(electrum.getAddressHistory.mock.calls).toEqual([[prior.address], [following.address]]);
    expect(events.size).toBe(recovered.addresses.length);
  }, 15_000);

  it('checks issued addresses beyond the normal gap and continues past a funded one', async () => {
    const { electrum, entries, events } = createReader();
    const { address } = await deriveP2wpkhAddress(mnemonic, 'external', 40, crypto);
    entries.set(address, { address, txid: '4'.repeat(64), height: 404 });
    const extended = await scanTransparentWallet({
      mnemonic, crypto, electrum, gapLimit: 2,
      issuedAddresses: [{ accountKey: 'bech32', branch: 'external', highestIssuedIndex: 40 }],
    });
    const branch = extended.addresses.filter((row) => row.accountKey === 'bech32' && row.branch === 'external');
    expect(branch.map((row) => row.index)).toEqual(Array.from({ length: 43 }, (_, i) => i));
    expect(extended.utxos).toHaveLength(1);
    expect(events.size).toBe(extended.addresses.length);
  });

  it('uses a notification arriving before the initial null reply', async () => {
    const { electrum, entries } = createReader();
    electrum.subscribeAddressStatus.mockImplementationOnce(async (address, listener) => {
      entries.set(address, { address, height: 0, txid: '8'.repeat(64) });
      listener(digest, address);
      return { status: null, unsubscribe: () => {} };
    });
    const snapshot = await scanTransparentWallet({ mnemonic, crypto, electrum, gapLimit: 1, includeHistory: true });
    expect(snapshot.history).toEqual([...entries.values()]);
    expect(snapshot.unconfirmedSats).toBe(500);
  });

  it('rejects invalid watches and lost connections instead of assuming no activity', async () => {
    const { electrum } = createReader();
    const scan = () => scanTransparentWallet({ mnemonic, crypto, electrum, gapLimit: 1 });
    electrum.subscribeAddressStatus.mockResolvedValueOnce({ status: 'invalid', unsubscribe: () => {} });
    await expect(scan()).rejects.toThrow('Invalid ElectrumX subscription status');
    electrum.subscribeAddressStatus.mockRejectedValueOnce(new Error('Lost connection'));
    await expect(scan()).rejects.toThrow('Lost connection');
    expect(electrum.getAddressHistory).not.toHaveBeenCalled();
  });

  it('retries inconsistent empty history for a positive watch and refuses to publish a false zero', async () => {
    const { electrum } = createReader();
    electrum.subscribeAddressStatus.mockResolvedValueOnce({ status: digest, unsubscribe: () => {} });
    await expect(scanTransparentWallet({ mnemonic, crypto, electrum, gapLimit: 1 }))
      .rejects.toThrow('Transparent wallet scan incomplete');
    expect(electrum.getAddressHistory).toHaveBeenCalledTimes(3);
  });

  it('accepts an emptied history if a newer null status supersedes the active one', async () => {
    const { electrum, entries, events } = createReader();
    const { address } = await deriveP2wpkhAddress(mnemonic, 'external', 0, crypto);
    entries.set(address, { address, height: 0, txid: '6'.repeat(64) });
    electrum.getAddressHistory.mockImplementationOnce(async () => {
      entries.delete(address);
      events.get(address)!(null, address);
      return [];
    });
    const snapshot = await scanTransparentWallet({ mnemonic, crypto, electrum, gapLimit: 1 });
    expect(snapshot.usedAddresses).toEqual([]);
    expect(electrum.getAddressHistory).toHaveBeenCalledTimes(1);
    expect(events.has(address)).toBe(true);
  });

  it('does not let incomplete or misordered derivation hide addresses', async () => {
    const { electrum } = createReader();
    for (const partial of [true, false]) {
      const badCrypto: typeof crypto = {
        ...crypto,
        async deriveAddresses(words, requests) {
          const batch = await crypto.deriveAddresses(words, requests);
          return partial ? batch.slice(1) : [...batch].reverse();
        },
      };
      await expect(scanTransparentWallet({ mnemonic, crypto: badCrypto, electrum, gapLimit: 2 }))
        .rejects.toThrow('incomplete or inconsistent batch');
    }
    expect(electrum.subscribeAddressStatus).not.toHaveBeenCalled();
  });

  it('stops before subscribing if the wallet locks during native derivation', async () => {
    const { electrum } = createReader();
    let current = true;
    const scan = scanTransparentWallet({ mnemonic, crypto, electrum, gapLimit: 1, isCurrent: () => current });
    current = false;
    await expect(scan).rejects.toThrow('cancelled');
    expect(electrum.subscribeAddressStatus).not.toHaveBeenCalled();
  });

  it('discards an old session after a UTXO read and restores coverage on a new one', async () => {
    const { electrum, entries } = createReader();
    const { address } = await deriveP2wpkhAddress(mnemonic, 'external', 0, crypto);
    entries.set(address, { address, height: 0, txid: '7'.repeat(64) });
    electrum.getAddressUtxos.mockImplementationOnce(async () => {
      electrum.connectionGeneration += 1;
      return [];
    });
    const options = { mnemonic, crypto, electrum, gapLimit: 1 };
    await expect(scanTransparentWallet(options)).rejects.toThrow('connection changed');
    expect(electrum.subscribeAddressStatus).toHaveBeenCalledTimes(8);
    const reconnected = await scanTransparentWallet(options);
    expect(reconnected.unconfirmedSats).toBe(500);
    expect(reconnected.addresses).toHaveLength(9);
    expect(electrum.subscribeAddressStatus).toHaveBeenCalledTimes(17);
  });
});
