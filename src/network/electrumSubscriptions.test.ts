import { bech32 } from 'bech32';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  addressToElectrumScripthash,
  ElectrumInvalidResponseError,
  ElectrumSessionUnhealthyError,
  NitoElectrumClient,
} from './electrum';

const single = 'blockchain.scripthash.subscribe';
const many = 'blockchain.nito.scripthash.subscribe_many';
const genesis = '00000000103d1acbedc9bb8ff2af8cb98a751965e784b4e1f978f3d5544c6c3c';
const digest = 'bc'.repeat(32);
const addresses = Array.from({ length: 160 }, (_, index) =>
  bech32.encode('nito', [0, ...bech32.toWords(new Uint8Array(20).fill(index))]));
const hashes = addresses.map(addressToElectrumScripthash);
type Request = { id: number; method: string; params: [string[]] };
type Row = { scripthash: string; status: string | null };

const mockPeer = (hosts = ['custom.invalid']) => {
  const peer = {
    features: { genesis_hash: genesis, nito_scripthash_subscribe_many: 20 } as unknown,
    reply: (rows: Row[]): unknown => rows,
    onBatch: (_socket: Socket, _rows: Row[]) => {},
    error: undefined as number | undefined,
    stall: false,
    requests: [] as Request[],
    sockets: [] as Socket[],
    active: 0,
    peak: 0,
  };

  class Socket {
    onopen?: () => void;
    onerror?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      peer.sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    emit(message: unknown) {
      this.onmessage?.({ data: JSON.stringify(message) });
    }
    close() {
      this.onclose?.();
    }
    send(raw: string) {
      const request: Request = JSON.parse(raw);
      peer.requests.push(request);
      const { id, method, params } = request;
      if (method === many) {
        peer.active++;
        peer.peak = Math.max(peer.active, peer.peak);
        if (peer.stall) return;
        queueMicrotask(() => {
          const rows = params[0].map((scripthash) => ({ scripthash, status: null }));
          peer.onBatch(this, rows);
          peer.active--;
          if (peer.error !== undefined) this.emit({ id, error: { code: peer.error, message: 'RPC failure' } });
          else this.emit({ id, result: peer.reply(rows) });
        });
        return;
      }

      const responses: Record<string, unknown> = {
        'server.version': ['ElectrumX', '1.4'],
        'server.features': peer.features,
        'blockchain.headers.subscribe': { height: 456 },
        [single]: null,
      };
      queueMicrotask(() => this.emit({ id, result: responses[method] }));
    }
  }

  vi.stubGlobal('WebSocket', Socket);
  const client = new NitoElectrumClient(
    hosts.map((host, priority) => ({ host, port: 50005, protocol: 'wss', priority })),
  );
  const subscribe = (count: number, listener = vi.fn()) => Promise.all(
    addresses.slice(0, count).map((address) => client.subscribeAddressStatus(address, listener)),
  );
  return { peer, client, subscribe };
};

describe('transparent subscriptions over ElectrumX', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('sends only ordered unique lowercase hashes in eight batches, at most two at a time', async () => {
    const { client, peer, subscribe } = mockPeer();
    await client.connect();
    expect(peer.requests.map((request) => request.method)).toEqual([
      'server.version', 'server.features', 'blockchain.headers.subscribe',
    ]);
    peer.requests.length = 0;
    const watches = await subscribe(160);
    expect(watches.every(({ status }) => status === null)).toBe(true);
    expect(peer.requests).toHaveLength(8);
    expect(peer.peak).toBe(2);
    peer.requests.forEach((request, i) => {
      expect(request).toEqual({
        id: expect.any(Number), jsonrpc: '2.0', method: many, params: [hashes.slice(20 * i, 20 * (i + 1))],
      });
      expect(new Set(request.params[0]).size).toBe(20);
      expect(request.params[0].every(hash => /^[a-f0-9]{64}$/u.test(hash))).toBe(true);
    });
    client.disconnect();
  });

  it('deduplicates within a batch and preserves the latest notification, including null', async () => {
    const { client, peer, subscribe } = mockPeer();
    const listener = vi.fn();
    const duplicate = vi.fn();
    peer.onBatch = (socket, rows) => {
      rows[1]!.status = digest;
      socket.emit({ method: single, params: [hashes[0], digest] });
      socket.emit({ method: single, params: [hashes[1], null] });
    };
    await client.connect();
    const [watches, other] = await Promise.all([
      subscribe(2, listener), client.subscribeAddressStatus(addresses[0]!, duplicate),
    ]);
    expect(peer.requests.at(-1)?.params).toEqual([hashes.slice(0, 2)]);
    expect(watches.map(watch => watch.status)).toEqual([digest, null]);
    expect(other.status).toBe(digest);
    expect(listener.mock.calls).toEqual([[digest, addresses[0]], [null, addresses[1]]]);
    other.unsubscribe();
    peer.sockets[0]!.emit({ method: single, params: [hashes[0], null] });
    expect(listener).toHaveBeenLastCalledWith(null, addresses[0]);
    expect(duplicate).toHaveBeenCalledTimes(1);
    client.disconnect();
  });

  it.each([null, {}, { genesis_hash: '00'.repeat(32) }])(
    'rejects missing or wrong network features before disclosing scripts: %j', async (features) => {
      const { client, peer, subscribe } = mockPeer();
      peer.features = features;
      await expect(subscribe(2)).rejects.toThrow('genesis');
      expect(peer.requests.map((request) => request.method)).toEqual(['server.version', 'server.features']);
      expect(client.connected).toBe(false);
      client.disconnect();
    },
  );

  it.each([undefined, 0, '20', 21])('uses individual calls when the capability is %j', async (capability) => {
    const { client, peer, subscribe } = mockPeer();
    peer.features = { genesis_hash: genesis, nito_scripthash_subscribe_many: capability };
    await subscribe(160);
    expect(client.groupedSubscriptions).toBe(false);
    expect(peer.requests.slice(3).map(({ method, params }) => [method, params]))
      .toEqual(hashes.map(hash => [single, [hash]]));
    client.disconnect();
  });

  it('remembers method-not-found until the next socket negotiates capabilities', async () => {
    const { client, peer, subscribe } = mockPeer();
    peer.error = -32601;
    await subscribe(2);
    await subscribe(2);
    expect(peer.requests.slice(3).map(request => request.method)).toEqual([many, single, single, single, single]);
    peer.error = undefined;
    peer.sockets[0]!.close();
    await client.connect();
    expect(client.groupedSubscriptions).toBe(true);
    expect(peer.requests.at(-1)?.method).toBe(many);
    client.disconnect();
  });

  const malformed: [string, (rows: Row[]) => unknown][] = [
    ['not an array', () => null],
    ['partial result', rows => rows.slice(0, 1)],
    ['extra row', rows => [...rows, rows[1]]],
    ['reordered', rows => rows.reverse()],
    ['duplicate', rows => [rows[0], rows[0]]],
    ['missing status', rows => [rows[0], { scripthash: hashes[1] }]],
    ['non-object row', rows => [rows[0], null]],
    ['wrong hash', rows => [rows[0], { scripthash: hashes[2], status: null }]],
    ['uppercase hash', rows => [rows[0], { scripthash: hashes[1]!.toUpperCase(), status: null }]],
    ['invalid status', rows => [rows[0], { scripthash: hashes[1], status: 'zz'.repeat(32) }]],
  ];
  it.each(malformed)('rejects the entire batch for %s without masking the error', async (_, reply) => {
    const { client, peer } = mockPeer();
    peer.reply = reply;
    const results = await Promise.allSettled(
      addresses.slice(0, 2).map(address => client.subscribeAddressStatus(address, vi.fn())),
    );
    for (const result of results) {
      expect(result).toMatchObject({ status: 'rejected', reason: expect.any(ElectrumInvalidResponseError) });
    }
    expect(peer.requests.slice(3).map(request => request.method)).toEqual([many]);
    peer.reply = rows => rows;
    peer.sockets[0]!.close();
    await client.connect();
    // Neither row was accepted. An abandoned listener would trigger replay here.
    expect(peer.requests).toHaveLength(7);
    client.disconnect();
  });

  it('restores on the new server before reporting connected, without replaying stale statuses', async () => {
    const { client, peer, subscribe } = mockPeer();
    const listener = vi.fn();
    const connected = vi.fn();
    client.subscribeConnectionState(({ connected: online }) => {
      if (online) connected();
    });
    await subscribe(2, listener);
    const previous = peer.sockets[0]!;
    const generation = client.connectionGeneration;
    previous.close();
    peer.onBatch = socket => socket.emit({ method: single, params: [hashes[0], digest] });
    await client.connect();
    previous.emit({ method: single, params: [hashes[0], null] });
    expect(client.connectionGeneration).toBeGreaterThan(generation);
    expect(listener.mock.calls).toEqual([[digest, addresses[0]], [null, addresses[1], true]]);
    expect(listener.mock.invocationCallOrder[1]).toBeLessThan(connected.mock.invocationCallOrder[1]!);
    peer.features = { genesis_hash: genesis };
    peer.sockets[1]!.close();
    await client.connect();
    expect(client.groupedSubscriptions).toBe(false);
    expect(peer.requests.slice(-5).map(request => request.method)).toEqual([
      'server.version', 'server.features', 'blockchain.headers.subscribe', single, single,
    ]);
    expect(listener.mock.calls.slice(-2)).toEqual([[null, addresses[0], true], [null, addresses[1], true]]);
    client.disconnect();
  });

  it('blocks replay on a different network and ignores its notifications', async () => {
    const { client, peer, subscribe } = mockPeer();
    const listener = vi.fn();
    await subscribe(2, listener);
    peer.sockets[0]!.close();
    peer.features = { genesis_hash: '00'.repeat(32), nito_scripthash_subscribe_many: 20 };
    await expect(client.connect()).rejects.toThrow('genesis');
    expect(peer.requests.slice(4).map(request => request.method)).toEqual(['server.version', 'server.features']);
    peer.sockets[1]!.emit({ method: single, params: [hashes[1], null] });
    expect(listener).not.toHaveBeenCalled();
    expect(client.connected).toBe(false);
    client.disconnect();
  });

  it.each([
    { params: [hashes[0], ''] },
    { params: [hashes[0], null], error: { code: -32000, message: 'not available' } },
    { params: [hashes[0], null], id: 1 },
  ])('invalidates the session on malformed live notifications %j', async notification => {
    const { client, peer, subscribe } = mockPeer();
    const listener = vi.fn();
    await subscribe(2, listener);
    peer.sockets[0]!.emit({ method: single, ...notification });
    expect(client.connected).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    client.disconnect();
  });

  it('rotates a single time when the next socket fails during grouped replay', async () => {
    const { client, peer, subscribe } = mockPeer(['first.invalid', 'second.invalid']);
    const listener = vi.fn();
    await subscribe(2, listener);
    peer.sockets[0]!.close();
    peer.onBatch = socket => {
      if (socket === peer.sockets[1]) socket.onerror?.();
    };
    await client.connect();
    expect(client.currentServerUrl).toContain('first.invalid');
    expect(peer.sockets).toHaveLength(3);
    expect(peer.requests.filter(request => request.method === 'server.features')).toHaveLength(3);
    expect(listener.mock.calls).toEqual([[null, addresses[0], true], [null, addresses[1], true]]);
    client.disconnect();
  });

  it.each(['pending', 'retry'])('cancels %s and queued batches before starting a replacement session', async mode => {
    vi.useFakeTimers();
    const { client, peer, subscribe } = mockPeer();
    await client.connect();
    if (mode === 'pending') peer.stall = true;
    else peer.error = -32000;
    const previous = Promise.allSettled(
      addresses.map(address => client.subscribeAddressStatus(address, vi.fn())),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(peer.requests.slice(3).map(request => request.method)).toEqual([many, many]);
    peer.sockets[0]!.close();
    peer.stall = false;
    peer.error = undefined;
    const current = subscribe(2);
    // Neither the old request timeout nor the retry delay has elapsed.
    for (const result of await previous) {
      expect(result).toMatchObject({ status: 'rejected', reason: expect.any(ElectrumSessionUnhealthyError) });
    }
    expect(await current).toHaveLength(2);
    expect(peer.requests.slice(5).map(request => request.method)).toEqual([
      'server.version', 'server.features', 'blockchain.headers.subscribe', many,
    ]);
    client.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels a pending connection on explicit disconnect, with no background reconnect', async () => {
    vi.useFakeTimers();
    const { client, peer } = mockPeer();
    client.subscribeConnectionState(vi.fn());
    const handshake = client.connect();
    client.disconnect();
    await expect(handshake).rejects.toBeInstanceOf(ElectrumSessionUnhealthyError);
    await vi.runAllTimersAsync();
    expect(client.connected).toBe(false);
    expect(peer.sockets).toHaveLength(1);
    expect(peer.requests).toHaveLength(0);
  });
});
