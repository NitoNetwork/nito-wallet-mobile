/// <reference types="node" />

import { createHash } from 'node:crypto';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { addressToElectrumScripthash, NITO_ELECTRUM_SERVERS, NitoElectrumClient } from './electrum';
import type { NitoWalletCryptoApi } from '../native/nitoWalletCryptoContract';
import { clearTransparentSubscriptions, observeTransparentAddresses } from '../services/transparentSubscriptions';
import { createNitoWalletCryptoTestDouble } from '../test/nitoWalletCryptoTestDouble';
import { deriveHdPath, HD_ACCOUNT_TEMPLATES } from '../wallet/hdAddress';
import { scanTransparentWallet } from '../wallet/transparentScan';

const grouped = 'blockchain.nito.scripthash.subscribe_many';

// Exclude key derivation from network timings. This deterministic fixture is public;
// never use a real wallet, or accept secrets from environment variables.
const prepareFixture = async () => {
  const crypto = createNitoWalletCryptoTestDouble();
  const mnemonic = entropyToMnemonic(createHash('sha256').update('Nito mobile empty HD benchmark 2026').digest(), wordlist);
  const requests = HD_ACCOUNT_TEMPLATES.flatMap(({ key, scriptType }) =>
    (['external', 'internal'] as const).flatMap((branch) =>
      Array.from({ length: 20 }, (_, index) => ({ path: deriveHdPath(key, branch, index), scriptType }))));
  const rows = await crypto.deriveAddresses(mnemonic, requests);
  const byPath = new Map(rows.map((row) => [row.path, row]));
  const cached: NitoWalletCryptoApi = {
    ...crypto,
    async deriveAddresses(_, batch) {
      return batch.map(({ path }) => {
        const row = byPath.get(path);
        if (!row) throw new Error('The benchmark requires an unused HD fixture.');
        return row;
      });
    },
  };
  return { crypto: cached, mnemonic, hashes: new Set(rows.map(({ address }) => addressToElectrumScripthash(address))) };
};

// Measure actual UTF-8 JSON text messages, not estimated TCP, TLS or WebSocket framing.
const observeTraffic = (hashes: Set<string>) => {
  const metrics = { requests: 0, sent: 0, received: 0, peak: 0, batches: 0, individual: 0, history: 0, balance: 0, utxo: 0 };
  const pending = new Set<number>();
  const watched = new Set<string>();
  const session = { sockets: 0, features: 0, received: 0, sent: 0 };
  vi.stubGlobal('WebSocket', class extends WebSocket {
    constructor(url: string) {
      super(url);
      session.sockets++;
      this.addEventListener('message', ({ data }) => {
        const { id } = JSON.parse(data);
        if (pending.delete(id)) metrics.received += Buffer.byteLength(data);
        else session.received += Buffer.byteLength(data);
      });
    }

    override send(data: string) {
      const { id, method, params } = JSON.parse(data);
      if (['server.version', 'server.features', 'blockchain.headers.subscribe'].includes(method)) {
        if (method === 'server.features') session.features++;
        session.sent += Buffer.byteLength(data);
      } else {
        const scripts: string[] = method === grouped ? params[0] : params;
        if (params.length !== 1 || !Array.isArray(scripts) || !scripts.length || scripts.length > 20
          || new Set(scripts).size !== scripts.length || scripts.some((hash) => !hashes.has(hash))) {
          throw new Error('Unexpected benchmark payload.');
        }
        if (method.endsWith('.subscribe') || method === grouped) {
          scripts.forEach((hash) => watched.add(hash));
          if (method === grouped) metrics.batches++;
          else metrics.individual++;
        }
        if (method.endsWith('.get_history')) metrics.history++;
        if (method.endsWith('.get_balance')) metrics.balance++;
        if (method.endsWith('.listunspent')) metrics.utxo++;
        pending.add(id);
        metrics.requests++;
        metrics.peak = Math.max(metrics.peak, pending.size);
        metrics.sent += Buffer.byteLength(data);
      }
      super.send(data);
    }
  });
  return { session, metrics, watched, pending };
};

describe.runIf(process.env.NITO_LIVE_TRANSPARENT_SYNC === '1')('official Mainnet WSS', () => {
  let fixture: Awaited<ReturnType<typeof prepareFixture>>;
  beforeAll(async () => { fixture = await prepareFixture(); }, 30_000);

  it.each(NITO_ELECTRUM_SERVERS)('watches 160 empty addresses on $host', async (server) => {
    const { metrics, session, watched, pending } = observeTraffic(fixture.hashes);
    const client = new NitoElectrumClient([server]);
    let stop: (() => void) | undefined;
    try {
      const start = performance.now();
      await client.connect();
      const connected = performance.now();
      const { mnemonic, crypto } = fixture;
      const snapshot = await scanTransparentWallet({ mnemonic, crypto, electrum: client, gapLimit: 20 });
      const scanned = performance.now();
      stop = observeTransparentAddresses(client, snapshot.addresses.map(({ address }) => address), () => {});
      const ready = performance.now();
      console.info('NITO_TRANSPARENT_SYNC', JSON.stringify({
        host: server.host, session, metrics, addresses: watched.size,
        scanMs: Math.round(scanned - connected), watchMs: Math.round(ready - scanned),
        connectMs: Math.round(connected - start), syncMs: Math.round(ready - connected), totalMs: Math.round(ready - start),
      }));
      expect(snapshot.addresses).toHaveLength(160);
      expect(snapshot.usedAddresses).toHaveLength(0);
      expect(pending.size).toBe(0);
      expect(watched.size).toBe(160);
      expect(session).toMatchObject({ sockets: 1, features: 1 });
      expect(metrics).toMatchObject({ requests: 8, batches: 8, individual: 0, history: 0, balance: 0, utxo: 0 });
      expect(metrics.peak).toBeLessThanOrEqual(2);
    } finally {
      stop?.();
      clearTransparentSubscriptions(client);
      client.disconnect();
      vi.unstubAllGlobals();
    }
  }, 120_000);
});
