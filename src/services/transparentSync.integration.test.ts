import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  addressToElectrumScripthash, NITO_MAINNET_GENESIS_HASH, NitoElectrumClient,
} from '../network/electrum';
import { createNitoWalletCryptoTestDouble } from '../test/nitoWalletCryptoTestDouble';
import type { NetworkState, Wallet } from '../ui/types';
import { clearTransparentSubscriptions } from './transparentSubscriptions';
import {
  createEmptyNetworkState, prefetchWalletSnapshot, synchronizeWalletNetwork,
  toQuickWalletSnapshot, WalletNetworkController, type WalletSyncOptions,
} from './walletNetworkController';
import { bindWalletSubscriptions } from './walletSubscriptionPolicy';

vi.mock('expo-secure-store', () => ({}));
vi.mock('../wallet/walletIdentity', () => ({ cryptoForWallet: () => createNitoWalletCryptoTestDouble() }));

const wallet = {
  walletId: 'offline-hd-fixture',
  mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
} as Wallet;
const many = 'blockchain.nito.scripthash.subscribe_many';
const single = 'blockchain.scripthash.subscribe';
const history = 'blockchain.scripthash.get_history';
const header = 'blockchain.headers.subscribe';
const digest = (digit: string) => digit.repeat(64);

// Exercise the real transport, derivation paths, discovery, network controller,
// history merging and mobile subscription policy. No real accounts or network.
const simulate = () => {
  const sockets: Socket[] = [];
  const calls: { method: string; param: string | string[] }[] = [];
  const payments = new Map<string, { tx_hash: string; height: number }>();
  const peer = { height: 100, stall: false, disconnectOnce: false, invalid: false };
  class Socket {
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(readonly url: string) {
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    close() { this.onclose?.(); }
    emit(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
    send(raw: string) {
      const { id, method, params: [param] } = JSON.parse(raw);
      calls.push({ method, param });
      if (method === many && peer.stall) return;
      queueMicrotask(() => {
        if (method === many && peer.disconnectOnce) {
          peer.disconnectOnce = false;
          this.close();
          return;
        }
        let result: unknown;
        switch (method) {
          case 'server.version': result = ['ElectrumX', '1.4']; break;
          case 'server.features':
            result = { genesis_hash: NITO_MAINNET_GENESIS_HASH, nito_scripthash_subscribe_many: 20 };
            break;
          case header: result = { height: peer.height, hex: 'aa' }; break;
          case many:
            result = peer.invalid ? [] : param.map((scripthash: string) => ({
              scripthash, status: payments.get(scripthash)?.tx_hash ?? null,
            }));
            break;
          case single: result = payments.get(param)?.tx_hash ?? null; break;
          case history: result = payments.has(param) ? [payments.get(param)] : []; break;
          case 'blockchain.scripthash.listunspent':
            result = [{ ...payments.get(param), value: 500, tx_pos: 0 }];
            break;
          case 'blockchain.transaction.get':
            result = '0100000001' + '11'.repeat(32) + '000000000100ffffffff0000000000';
            break;
          default: throw new Error('Unexpected RPC: ' + method);
        }
        this.emit({ id, result });
      });
    }
  }
  vi.stubGlobal('WebSocket', Socket);
  const controller = new WalletNetworkController();
  const open = (host: string) => new NitoElectrumClient([
    { host, protocol: 'wss', port: 50005, priority: 1 },
  ]);
  let client = open('first.invalid');
  let session = controller.beginWalletSession(wallet.walletId);
  let network: NetworkState = createEmptyNetworkState();
  let detach: (() => void) | undefined;
  const queued: WalletSyncOptions[] = [];
  const saveHistory = vi.fn();
  const saveSnapshot = vi.fn();
  const setError = vi.fn();
  const request = (options: WalletSyncOptions) => controller.requestOrQueueSync(options, (next) => queued.push(next));
  const bind = () => {
    detach?.();
    const owner = session;
    detach = bindWalletSubscriptions({
      client,
      snapshot: network.snapshot,
      getNetwork: () => network,
      isCurrent: () => controller.isCurrent(owner),
      isSynchronizing: () => controller.syncInFlight,
      request,
      onHeightAdvance: (height) => { network = { ...network, height }; },
      onConnectionError: () => { network = { ...network, status: 'error' }; },
    });
  };
  const stop = () => {
    controller.cancel();
    detach?.();
    clearTransparentSubscriptions(client);
    client.disconnect();
    queued.length = 0;
  };
  const sync = async (options: WalletSyncOptions = {}) => {
    const currentClient = client;
    await synchronizeWalletNetwork({
      controller,
      getWallet: () => wallet, getNetwork: () => network, getClient: () => currentClient,
      setClient: vi.fn(), actionPending: () => false,
      readHistoryCache: async () => ({
        status: 'hit', value: { history: network.snapshot?.history ?? [], fullHistoryHeight: peer.height },
      }),
      readHdAddressRequirements: async () => [],
      saveHistory, saveSnapshot, setError,
      publishNetwork: (next) => { network = next; },
      setHistorySyncing: vi.fn(), setHistoryProgress: vi.fn(), setBalanceRefreshing: vi.fn(),
      finishSync: () => controller.finishSync((next) => queued.push(next)),
      messages: { noActiveWallet: 'locked', networkUnavailable: 'offline', walletStorageUnavailable: 'storage' },
    }, false, options);
  };
  return {
    peer, payments, queued, calls, saveHistory, saveSnapshot, setError, sockets,
    get network() { return network; },
    get client() { return client; },
    get socket() { return sockets[sockets.length - 1]!; },
    count: (method: string) => calls.filter((entry) => entry.method === method).length,
    sync, bind, stop,
    restore(host: string) {
      stop();
      session = controller.beginWalletSession(wallet.walletId);
      client = open(host);
      network = network.snapshot
        ? { ...network, status: 'syncing', snapshot: toQuickWalletSnapshot(network.snapshot) }
        : createEmptyNetworkState();
    },
  };
};

describe('mobile transparent synchronization', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('restarts an interrupted scan and reconciles a same-height payment missed while disconnected', async () => {
    const app = simulate();
    app.peer.disconnectOnce = true;
    app.bind();
    await app.sync();
    expect(app.network.status).toBe('connected');
    expect(app.queued).toHaveLength(0);
    expect(app.count('server.features')).toBe(2);
    app.bind();
    const address = app.network.snapshot!.addresses.find((row) => row.accountKey === 'bech32')!.address;
    const hash = addressToElectrumScripthash(address);
    const old = app.socket;
    old.close();
    app.payments.set(hash, { tx_hash: digest('a'), height: 0 });
    await app.client.connect();
    expect(app.count('server.features')).toBe(3);
    expect(app.queued.shift()).toMatchObject({ rescanGap: true });
    const restored = app.count(many);
    await app.sync({ force: true, rescanGap: true });
    expect(app.count(many)).toBe(restored);
    expect(app.network.snapshot?.unconfirmedSats).toBe(500);
    old.emit({ method: single, params: [hash, null] });
    await Promise.resolve();
    expect(app.queued).toHaveLength(0);
    app.stop();
  }, 20_000);

  it('does not publish an invalid batch as an empty wallet or reuse stale quick data after a server switch', async () => {
    const app = simulate();
    await app.sync();
    const hash = addressToElectrumScripthash(app.network.snapshot!.addresses[0]!.address);
    app.payments.set(hash, { tx_hash: digest('a'), height: 10 });
    app.restore('custom.invalid');
    await app.sync();
    expect(app.network.serverUrl).toContain('custom.invalid');
    expect(app.network.snapshot?.balanceSats).toBe(500);
    app.restore('other.invalid');
    app.peer.invalid = true;
    app.saveSnapshot.mockClear();
    app.saveHistory.mockClear();
    await app.sync();
    expect(app.network.status).toBe('error');
    expect(app.network.snapshot?.balanceSats).toBe(500);
    expect(app.saveHistory).not.toHaveBeenCalled();
    expect(app.saveSnapshot).not.toHaveBeenCalled();
    expect(app.client.connected).toBe(false);
    app.stop();
  }, 15_000);

  it('drops a locked session with stalled watches and starts again on foreground unlock', async () => {
    const app = simulate();
    app.peer.stall = true;
    const interrupted = app.sync();
    await vi.waitFor(() => expect(app.count(many)).toBe(2), { timeout: 10_000 });
    app.restore('first.invalid');
    app.peer.stall = false;
    await interrupted;
    expect(app.saveSnapshot).not.toHaveBeenCalled();
    expect(app.setError).not.toHaveBeenCalled();
    await app.sync();
    expect(app.network.status).toBe('connected');
    expect(app.network.snapshot?.addresses).toHaveLength(160);
    expect(app.count(many)).toBe(10);
    expect(app.saveSnapshot).toHaveBeenCalledOnce();
    app.stop();
  }, 20_000);

  it('reuses prefetched watches and reconciles a first payment, RBF, a block and reorg', async () => {
    const app = simulate();
    const preload = await prefetchWalletSnapshot(wallet, app.client);
    const row = preload.snapshot.addresses.find((address) =>
      address.accountKey === 'taproot' && address.branch === 'external' && address.index === 19)!;
    const hash = addressToElectrumScripthash(row.address);
    expect(app.count(many)).toBe(8);
    await app.sync();
    app.bind();
    expect(app.count(many)).toBe(8);
    expect(app.count(history)).toBe(0);
    const receive = async (digit: string) => {
      app.payments.set(hash, { tx_hash: digest(digit), height: 0 });
      app.socket.emit({ method: single, params: [hash, digest(digit)] });
      await Promise.resolve();
      expect(app.queued).toEqual([{ force: true, silent: true, onlyAddresses: [row.address] }]);
      await app.sync(app.queued.shift());
      app.bind();
      expect(app.network.snapshot?.unconfirmedSats).toBe(500);
      expect(app.network.snapshot?.history.map((entry) => entry.txid)).toEqual([digest(digit)]);
    };
    await receive('1');
    expect(app.count(many)).toBe(9);
    expect(app.network.snapshot?.addresses).toHaveLength(180);
    await receive('2');
    expect(app.count(history)).toBe(2);
    app.payments.set(hash, { tx_hash: digest('2'), height: 101 });
    app.socket.emit({ method: header, params: [{ height: ++app.peer.height, hex: 'bb' }] });
    expect(app.queued[0]?.pendingOnly).toBe(true);
    await app.sync(app.queued.shift());
    expect(app.network.snapshot?.spendableSats).toBe(500);
    expect(app.network.snapshot?.history[0]?.height).toBe(101);
    app.payments.set(hash, { tx_hash: digest('2'), height: 0 });
    app.socket.emit({ method: header, params: [{ height: 101, hex: 'cc' }] });
    expect(app.queued[0]?.rescanGap).toBe(true);
    await app.sync(app.queued.shift());
    expect(app.network.snapshot?.history[0]?.height).toBe(0);
    app.payments.delete(hash);
    app.socket.emit({ method: single, params: [hash, null] });
    await Promise.resolve();
    await app.sync(app.queued.shift());
    expect(app.network.snapshot?.balanceSats).toBe(0);
    expect(app.network.snapshot?.history).toEqual([]);
    // The peer silently lost its watch: manual refresh must sample a new
    // status, even at the same height and without a notification.
    app.payments.set(hash, { tx_hash: digest('3'), height: 0 });
    await app.sync({ force: true, silent: true, recheckSubscriptions: true });
    expect(app.network.snapshot?.history.map((entry) => entry.txid)).toEqual([digest('3')]);
    expect(app.network.snapshot?.unconfirmedSats).toBe(500);
    expect(app.setError).not.toHaveBeenCalled();
    app.stop();
  }, 15_000);
});
