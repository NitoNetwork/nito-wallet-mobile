import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NITO_MAINNET_GENESIS_HASH } from '../network/electrum';

import {
  createElectrumClient,
  createFeeQuoteBook,
  getElectrumServerPreference,
  loadElectrumServerPreference,
  parseCustomElectrumServerUrl,
  restoreOfficialElectrumServers,
  saveCustomElectrumServerPreference,
} from './electrumClientFactory';

const secureStore = vi.hoisted(() => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));
const diagnostics = vi.hoisted(() => ({
  reportNonFinancialFailure: vi.fn(),
}));

vi.mock('expo-secure-store', () => secureStore);
vi.mock('./diagnostics', () => diagnostics);

describe('Electrum client factory', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    secureStore.getItemAsync.mockResolvedValue(null);
    secureStore.setItemAsync.mockResolvedValue(undefined);
    secureStore.deleteItemAsync.mockResolvedValue(undefined);
    await loadElectrumServerPreference();
  });

  it('accepts only manually entered WSS hosts with a valid port', () => {
    expect(parseCustomElectrumServerUrl(' wss://node.example.org:50005 ')).toEqual({
      host: 'node.example.org',
      port: 50005,
      protocol: 'wss',
      priority: 1,
    });
    expect(parseCustomElectrumServerUrl('wss://192.0.2.10:443').host).toBe('192.0.2.10');
    expect(() => parseCustomElectrumServerUrl('ws://node.example.org:50005')).toThrow(
      'wss',
    );
    expect(() => parseCustomElectrumServerUrl('wss://bad_host:50005')).toThrow('host');
    expect(() => parseCustomElectrumServerUrl('wss://node.example.org:0')).toThrow('port');
    expect(() => parseCustomElectrumServerUrl('wss://node.example.org:65536')).toThrow('port');
    expect(() => parseCustomElectrumServerUrl('wss://node.example.org:50005/path')).toThrow(
      'format',
    );
  });

  it('uses a saved custom server exclusively and names it when connection fails', async () => {
    const openedUrls: string[] = [];
    class RefusingWebSocket {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;

      constructor(url: string) {
        openedUrls.push(url);
        queueMicrotask(() => this.onerror?.());
      }

      send() {}
      close() {
        this.onclose?.();
      }
    }
    vi.stubGlobal('WebSocket', RefusingWebSocket);
    secureStore.getItemAsync.mockResolvedValueOnce('wss://private.example.org:50005');

    await loadElectrumServerPreference();
    const client = createElectrumClient();

    await expect(client.connect()).rejects.toThrow('wss://private.example.org:50005');
    expect(openedUrls).toEqual(['wss://private.example.org:50005']);

    await restoreOfficialElectrumServers();
    expect(getElectrumServerPreference().mode).toBe('official');
    expect(createElectrumClient().currentServerUrl).toContain('electrum1.nito.network');
  });

  it('never sends fee queries to another server when a custom server is selected', async () => {
    secureStore.getItemAsync.mockResolvedValueOnce('wss://private.example.org:50005');
    await loadElectrumServerPreference();
    const client = createElectrumClient();
    const socket = vi.fn();
    vi.stubGlobal('WebSocket', socket);
    const request = vi.spyOn(client, 'request').mockResolvedValue(-1);
    const book = createFeeQuoteBook(client, () => true);
    await expect(book.quote({ mode: 'auto' })).rejects.toMatchObject({ issue: 'unavailable' });
    await expect(book.quote({ mode: 'manual', input: '5' })).resolves.toEqual({ mode: 'manual', rate: 5n });
    expect(socket).not.toHaveBeenCalled();
    expect(request.mock.calls).toEqual([['blockchain.relayfee', []], ['blockchain.estimatefee', [6]]]);
  });

  it('checks mainnet before saving and uses individual subscriptions on a legacy custom server', async () => {
    const methods: string[] = [];
    let genesis = '0'.repeat(64);
    class HandshakeWebSocket {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;

      constructor(_url: string) {
        queueMicrotask(() => this.onopen?.());
      }

      send(raw: string) {
        const request = JSON.parse(raw) as { id: number; method: string };
        methods.push(request.method);
        const result = request.method === 'server.version'
          ? ['Nito-ElectrumX', '1.4']
          : request.method === 'server.features' ? { genesis_hash: genesis }
          : request.method === 'blockchain.scripthash.subscribe' ? null
          : { height: 952_543 };
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ id: request.id, result }) });
        });
      }

      close() {
        this.onclose?.();
      }
    }
    vi.stubGlobal('WebSocket', HandshakeWebSocket);
    let modeDuringInvalidation = '';
    await expect(saveCustomElectrumServerPreference('wss://private.example.org:50005', vi.fn()))
      .rejects.toThrow();
    expect(methods).toEqual(['server.version', 'server.features']);
    expect(secureStore.setItemAsync).not.toHaveBeenCalled();
    genesis = NITO_MAINNET_GENESIS_HASH;

    const preference = await saveCustomElectrumServerPreference(
      'wss://private.example.org:50005',
      () => {
        modeDuringInvalidation = getElectrumServerPreference().mode;
      },
    );

    expect(methods).toContain('server.version');
    expect(secureStore.setItemAsync).toHaveBeenCalledWith(
      expect.any(String),
      'wss://private.example.org:50005',
    );
    expect(modeDuringInvalidation).toBe('official');
    expect(preference).toMatchObject({
      mode: 'custom',
      customServerUrl: 'wss://private.example.org:50005',
    });
    expect(createElectrumClient().currentServerUrl).toBe(
      'wss://private.example.org:50005',
    );
    const client = createElectrumClient();
    const watch = await client.subscribeAddressStatus('nito1qcr8te4kr609gcawutmrza0j4xv80jy8z540c02', vi.fn());
    expect(watch.status).toBeNull();
    expect(methods.slice(-4)).toEqual([
      'server.version', 'server.features', 'blockchain.headers.subscribe', 'blockchain.scripthash.subscribe',
    ]);
    watch.unsubscribe();
    client.disconnect();
  });

  it('never saves or activates a server with an invalid server.version response', async () => {
    class InvalidHandshakeWebSocket {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;

      constructor(_url: string) {
        queueMicrotask(() => this.onopen?.());
      }

      send(raw: string) {
        const request = JSON.parse(raw) as { id: number };
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ id: request.id, result: null }) });
        });
      }
      close() {
        this.onclose?.();
      }
    }
    vi.stubGlobal('WebSocket', InvalidHandshakeWebSocket);

    await expect(
      saveCustomElectrumServerPreference('wss://offline.example.org:50005'),
    ).rejects.toThrow('wss://offline.example.org:50005');
    expect(secureStore.setItemAsync).not.toHaveBeenCalled();
    expect(getElectrumServerPreference().mode).toBe('official');
  });

  it('keeps settings recoverable after an unreadable preference or an offline custom server', async () => {
    secureStore.getItemAsync.mockResolvedValueOnce('invalid persisted value');
    await expect(loadElectrumServerPreference()).resolves.toMatchObject({
      mode: 'recovery',
    });
    expect(() => createElectrumClient()).toThrow('Settings');

    const invalidations: string[] = [];
    await restoreOfficialElectrumServers(() => invalidations.push('invalidated'));
    expect(invalidations).toEqual(['invalidated']);
    expect(secureStore.deleteItemAsync).toHaveBeenCalledWith(expect.any(String));
    expect(getElectrumServerPreference().mode).toBe('official');
    expect(createElectrumClient().currentServerUrl).toContain('electrum1.nito.network');
  });
});
