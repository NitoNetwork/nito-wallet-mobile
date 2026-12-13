import { sha256 } from '@noble/hashes/sha2.js';
import * as btc from '@scure/btc-signer';
import { bech32, bech32m } from 'bech32';
import { createConcurrencyLimiter } from '../services/concurrency';

const ELECTRUM_PROTOCOL_VERSION = '1.4';
const DEFAULT_TIMEOUT_MS = 30_000;
const ELECTRUM_REQUEST_MAX_ATTEMPTS = 3;
const ELECTRUM_REQUEST_RETRY_DELAY_MS = 100;
const ELECTRUM_RECONNECT_MAX_DELAY_MS = 10_000;
export const DEFAULT_ELECTRUM_MAX_CONCURRENT_REQUESTS = 6;
export const NITO_MAINNET_GENESIS_HASH = '00000000103d1acbedc9bb8ff2af8cb98a751965e784b4e1f978f3d5544c6c3c';
const SUBSCRIBE = 'blockchain.scripthash.subscribe';
const SUBSCRIBE_MANY = 'blockchain.nito.scripthash.subscribe_many';
const SUBSCRIPTION_BATCH_SIZE = 20;
const SUBSCRIPTION_BATCH_CONCURRENCY = 2;

export type ElectrumServer = {
  host: string;
  port: number;
  protocol: 'wss';
  priority: number;
};

export type ElectrumBalance = {
  confirmedSats: number;
  unconfirmedSats: number;
  totalSats: number;
};

export type ElectrumUtxo = {
  txid: string;
  vout: number;
  valueSats: number;
  height: number;
  address: string;
  confirmations: number;
  isCoinbase?: boolean;
  rawTx?: string;
};

export type ElectrumHistoryEntry = {
  txid: string;
  height: number;
  address: string;
  direction?: 'sent' | 'received' | 'self';
  counterparty?: string;
  amountSats?: number;
  feeSats?: number;
  blockTime?: number;
  /**
   * Set when the amounts were carried over from a mempool sighting so the row
   * shows something useful straight away. A mempool transaction can still be
   * replaced or dropped, so the confirmed block remains the source of truth:
   * the entry stays queued for enrichment until the confirmed data lands.
   */
  provisional?: boolean;
  /** True only for history actually returned by Electrum, never for local broadcasts. */
  networkObserved?: boolean;
};

export type ElectrumVerboseTransaction = {
  txid?: string;
  time?: number;
  blocktime?: number;
  vin: {
    txid?: string;
    vout?: number;
    coinbase?: string;
  }[];
  vout: {
    n?: number;
    value: number | string;
    scriptPubKey?: {
      address?: string;
      addresses?: string[];
    };
  }[];
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type QueuedRequest = {
  queuedAt: number;
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

export type ElectrumRequestMetrics = Readonly<{
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  peakInFlight: number;
  maxQueueDepth: number;
  totalQueueWaitMs: number;
}>;

export type NitoElectrumClientOptions = {
  timeoutMs?: number;
  maxConcurrentRequests?: number;
  reconnectDelayMs?: number;
};

export class ElectrumSessionUnhealthyError extends Error {
  readonly originalError: Error;

  constructor(cause: unknown) {
    const originalError = cause instanceof Error ? cause : new Error(String(cause));
    super(originalError.message);
    this.name = 'ElectrumSessionUnhealthyError';
    this.originalError = originalError;
  }
}

export class ElectrumInvalidResponseError extends Error {
  constructor(method: string, detail: string) {
    super(`ElectrumX returned an invalid ${method} response: ${detail}.`);
    this.name = 'ElectrumInvalidResponseError';
  }
}

export class ElectrumRpcError extends Error {
  readonly code: number | undefined;

  constructor(message: string, code?: number) {
    super(message);
    this.name = 'ElectrumRpcError';
    this.code = code;
  }
}

type JsonRpcResponse = {
  id?: number;
  method?: string;
  params?: unknown[];
  result?: unknown;
  error?: { message?: string; code?: number };
};

type ScripthashStatusListener = (status: string | null, restored?: boolean) => void;
type ScripthashWatch = {
  listeners: Set<ScripthashStatusListener>;
  notification?: { status: string | null };
};
type SubscriptionBatch = {
  hashes: string[];
  response: Promise<(string | null)[]>;
};
type BlockHeightListener = (height: number, previousHeight: number) => void;
export type ElectrumConnectionState = Readonly<{
  connected: boolean;
  serverUrl: string;
  reconnected: boolean;
  error?: Error;
}>;
type ConnectionStateListener = (state: ElectrumConnectionState) => void;

const MAX_TRANSACTION_HEX_LENGTH = 800_000 * 2;

const isRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
);
const isSafeInteger = (value: unknown, minimum = 0): value is number => (
  typeof value === 'number'
  && Number.isSafeInteger(value)
  && value >= minimum
);
const isTxid = (value: unknown): value is string => (
  typeof value === 'string' && /^[0-9a-f]{64}$/iu.test(value)
);
const isTransactionHex = (value: unknown): value is string => (
  typeof value === 'string'
  && value.length > 0
  && value.length <= MAX_TRANSACTION_HEX_LENGTH
  && value.length % 2 === 0
  && /^[0-9a-f]+$/iu.test(value)
);
const isSubscriptionStatus = (value: unknown): value is string | null => (
  value === null || isTxid(value)
);

const validateHeader = (
  value: unknown,
  method = 'blockchain.headers.subscribe',
): { height: number; hex?: string } => {
  if (!isRecord(value) || !isSafeInteger(value.height)) {
    throw new ElectrumInvalidResponseError(method, 'height must be a non-negative safe integer');
  }
  if (
    value.hex !== undefined
    && (
      typeof value.hex !== 'string'
      || value.hex.length === 0
      || value.hex.length % 2 !== 0
      || !/^[0-9a-f]+$/iu.test(value.hex)
    )
  ) {
    throw new ElectrumInvalidResponseError(method, 'hex must be an even-length hexadecimal string');
  }
  return {
    height: value.height,
    ...(typeof value.hex === 'string' ? { hex: value.hex.toLowerCase() } : {}),
  };
};

const validateBalance = (value: unknown): { confirmed: number; unconfirmed: number } => {
  if (
    !isRecord(value)
    || !isSafeInteger(value.confirmed)
    || !isSafeInteger(value.unconfirmed, Number.MIN_SAFE_INTEGER)
  ) {
    throw new ElectrumInvalidResponseError(
      'blockchain.scripthash.get_balance',
      'confirmed and unconfirmed must be safe integers',
    );
  }
  return { confirmed: value.confirmed, unconfirmed: value.unconfirmed };
};

const validateUtxos = (
  value: unknown,
): readonly { tx_hash: string; tx_pos: number; value: number; height: number }[] => {
  if (!Array.isArray(value)) {
    throw new ElectrumInvalidResponseError(
      'blockchain.scripthash.listunspent',
      'result must be an array',
    );
  }
  let aggregateValue = 0;
  return value.map((entry, index) => {
    if (
      !isRecord(entry)
      || !isTxid(entry.tx_hash)
      || !isSafeInteger(entry.tx_pos)
      || !isSafeInteger(entry.value)
      || !isSafeInteger(entry.height)
    ) {
      throw new ElectrumInvalidResponseError(
        'blockchain.scripthash.listunspent',
        `entry ${index} has invalid fields`,
      );
    }
    aggregateValue += entry.value;
    if (!Number.isSafeInteger(aggregateValue)) {
      throw new ElectrumInvalidResponseError(
        'blockchain.scripthash.listunspent',
        'aggregate value exceeds the safe integer range',
      );
    }
    return {
      tx_hash: entry.tx_hash.toLowerCase(),
      tx_pos: entry.tx_pos,
      value: entry.value,
      height: entry.height,
    };
  });
};

const validateHistory = (
  value: unknown,
): readonly { tx_hash: string; height: number }[] => {
  if (!Array.isArray(value)) {
    throw new ElectrumInvalidResponseError(
      'blockchain.scripthash.get_history',
      'result must be an array',
    );
  }
  return value.map((entry, index) => {
    if (
      !isRecord(entry)
      || !isTxid(entry.tx_hash)
      || !isSafeInteger(entry.height, -1)
    ) {
      throw new ElectrumInvalidResponseError(
        'blockchain.scripthash.get_history',
        `entry ${index} has invalid fields`,
      );
    }
    return { tx_hash: entry.tx_hash.toLowerCase(), height: entry.height };
  });
};

const validateVerboseTransaction = (
  value: unknown,
  requestedTxid: string,
): ElectrumVerboseTransaction => {
  if (!isRecord(value) || !Array.isArray(value.vin) || !Array.isArray(value.vout)) {
    throw new ElectrumInvalidResponseError(
      'blockchain.transaction.get',
      `transaction ${requestedTxid} is not an object with vin and vout arrays`,
    );
  }
  if (value.txid !== undefined && !isTxid(value.txid)) {
    throw new ElectrumInvalidResponseError(
      'blockchain.transaction.get',
      `transaction ${requestedTxid} has an invalid txid`,
    );
  }
  for (const field of ['time', 'blocktime'] as const) {
    if (value[field] !== undefined && !isSafeInteger(value[field])) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.get',
        `transaction ${requestedTxid} has an invalid ${field}`,
      );
    }
  }

  const vin = value.vin.map((input, index) => {
    if (!isRecord(input)) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.get',
        `transaction ${requestedTxid} input ${index} is invalid`,
      );
    }
    const coinbase = input.coinbase;
    const inputTxid = input.txid;
    const inputVout = input.vout;
    const hasCoinbase = typeof coinbase === 'string' && coinbase.length > 0;
    const hasOutpoint = isTxid(inputTxid) && isSafeInteger(inputVout);
    if (!hasCoinbase && !hasOutpoint) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.get',
        `transaction ${requestedTxid} input ${index} has no valid outpoint`,
      );
    }
    return {
      ...(hasOutpoint ? { txid: (inputTxid as string).toLowerCase(), vout: inputVout as number } : {}),
      ...(hasCoinbase ? { coinbase } : {}),
    };
  });

  const vout = value.vout.map((output, index) => {
    if (!isRecord(output)) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.get',
        `transaction ${requestedTxid} output ${index} is invalid`,
      );
    }
    const numericValue = typeof output.value === 'number'
      ? output.value
      : typeof output.value === 'string' && output.value.trim() !== ''
        ? Number(output.value)
        : Number.NaN;
    if (!Number.isFinite(numericValue) || numericValue < 0) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.get',
        `transaction ${requestedTxid} output ${index} has an invalid value`,
      );
    }
    if (!Number.isSafeInteger(Math.round(numericValue * 100_000_000))) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.get',
        `transaction ${requestedTxid} output ${index} exceeds the safe integer range`,
      );
    }
    if (output.n !== undefined && !isSafeInteger(output.n)) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.get',
        `transaction ${requestedTxid} output ${index} has an invalid index`,
      );
    }
    if (output.scriptPubKey !== undefined && !isRecord(output.scriptPubKey)) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.get',
        `transaction ${requestedTxid} output ${index} has an invalid script`,
      );
    }
    const scriptPubKey = output.scriptPubKey as Record<string, unknown> | undefined;
    if (
      scriptPubKey?.address !== undefined
      && typeof scriptPubKey.address !== 'string'
    ) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.get',
        `transaction ${requestedTxid} output ${index} has an invalid address`,
      );
    }
    if (
      scriptPubKey?.addresses !== undefined
      && (
        !Array.isArray(scriptPubKey.addresses)
        || scriptPubKey.addresses.some((address) => typeof address !== 'string')
      )
    ) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.get',
        `transaction ${requestedTxid} output ${index} has invalid addresses`,
      );
    }
    return {
      ...(isSafeInteger(output.n) ? { n: output.n } : {}),
      value: output.value as number | string,
      ...(scriptPubKey ? {
        scriptPubKey: {
          ...(typeof scriptPubKey.address === 'string' ? { address: scriptPubKey.address } : {}),
          ...(Array.isArray(scriptPubKey.addresses)
            ? { addresses: scriptPubKey.addresses as string[] }
            : {}),
        },
      } : {}),
    };
  });

  return {
    ...(typeof value.txid === 'string' ? { txid: value.txid.toLowerCase() } : {}),
    ...(typeof value.time === 'number' ? { time: value.time } : {}),
    ...(typeof value.blocktime === 'number' ? { blocktime: value.blocktime } : {}),
    vin,
    vout,
  };
};

export const isElectrumTransactionNotFoundError = (error: unknown): boolean => (
  error instanceof ElectrumRpcError
  && /no such mempool|not found|unknown transaction|transaction.*unknown/iu.test(error.message)
);

export const NITO_ELECTRUM_SERVERS: ElectrumServer[] = [
  { host: 'electrum1.nito.network', port: 50005, protocol: 'wss', priority: 1 },
  { host: 'electrum1.nitopool.online', port: 50005, protocol: 'wss', priority: 2 },
];

export const NITO_ADDRESS_NETWORK = {
  bech32: 'nito',
  pubKeyHash: 0x00,
  scriptHash: 0x05,
  wif: 0x80,
  bip32: {
    public: 0x0488b21e,
    private: 0x0488ade4,
  },
};

const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

const concatBytes = (...chunks: Uint8Array[]) => {
  const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;

  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }

  return output;
};

const opForWitnessVersion = (version: number) => {
  if (version === 0) {
    return 0x00;
  }

  if (version >= 1 && version <= 16) {
    return 0x50 + version;
  }

  throw new Error(`Unsupported witness version: ${version}`);
};

export const scriptPubKeyForNitoAddress = (address: string) => {
  const normalized = address.trim();
  const lower = normalized.toLowerCase();

  if (!lower.startsWith('nito1')) {
    const decoded = btc.Address(NITO_ADDRESS_NETWORK).decode(normalized);

    if (decoded && decoded.type === 'pkh' && 'hash' in decoded) {
      const hash = Uint8Array.from(decoded.hash);
      return concatBytes(Uint8Array.from([0x76, 0xa9, 0x14]), hash, Uint8Array.from([0x88, 0xac]));
    }

    if (decoded && decoded.type === 'sh' && 'hash' in decoded) {
      const hash = Uint8Array.from(decoded.hash);
      return concatBytes(Uint8Array.from([0xa9, 0x14]), hash, Uint8Array.from([0x87]));
    }

    throw new Error('Unsupported Nito address.');
  }

  if (!lower.startsWith('nito1q') && !lower.startsWith('nito1p')) {
    throw new Error('Private address unavailable in this public version.');
  }

  const decoded = lower.startsWith('nito1p') ? bech32m.decode(lower) : bech32.decode(lower);

  if (decoded.prefix !== 'nito') {
    throw new Error(`Prefixe Bech32 inattendu: ${decoded.prefix}`);
  }

  const [version, ...programWords] = decoded.words;
  if (typeof version !== 'number') {
    throw new Error('Version witness manquante.');
  }

  const program = Uint8Array.from(bech32.fromWords(programWords));

  return concatBytes(Uint8Array.from([opForWitnessVersion(version), program.length]), program);
}
export const electrumScripthashFromScript = (scriptPubKey: Uint8Array) => {
  const digest = sha256(scriptPubKey);
  return toHex(Uint8Array.from(digest).reverse());
};

export const addressToElectrumScripthash = (address: string) =>
  electrumScripthashFromScript(scriptPubKeyForNitoAddress(address));

export class NitoElectrumClient {
  private readonly servers: ElectrumServer[];
  private readonly timeoutMs: number;
  private readonly maxConcurrentRequests: number;
  private readonly reconnectDelayMs: number;
  private currentServerIndex = 0;
  private requestId = 1;
  private socket: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private pending = new Map<number, PendingRequest>();
  private requestQueue: QueuedRequest[] = [];
  private activeRequests = 0;
  private requestMetrics: ElectrumRequestMetrics = {
    totalRequests: 0,
    successfulRequests: 0,
    failedRequests: 0,
    peakInFlight: 0,
    maxQueueDepth: 0,
    totalQueueWaitMs: 0,
  };
  private scripthashListeners = new Map<string, ScripthashWatch>();
  private pendingWatches = new Set<() => void>();
  private subscriptionLimiter = createConcurrencyLimiter(SUBSCRIPTION_BATCH_CONCURRENCY);
  private subscriptionBatch?: SubscriptionBatch;
  private manySupported = false;
  private session = new AbortController();
  private networkVerified = false;
  private generation = 0;
  private lifetime = 0;
  private blockHeightListeners = new Set<BlockHeightListener>();
  private connectionStateListeners = new Set<ConnectionStateListener>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private reconnectEnabled = false;
  private hasConnectedBefore = false;
  private blockHeaderFingerprint = '';
  private tipRevision = 0;

  /** Changes on reconnect and on a new tip, including a same-height reorganisation. */
  get chainRevision() { return this.tipRevision; }

  /** Changes when the socket is retired, not when the chain tip advances. */
  get connectionGeneration() { return this.generation; }
  get groupedSubscriptions() { return this.manySupported; }

  connected = false;
  blockHeight = 0;

  constructor(
    servers = NITO_ELECTRUM_SERVERS,
    timeoutOrOptions: number | NitoElectrumClientOptions = {},
  ) {
    const options = typeof timeoutOrOptions === 'number'
      ? { timeoutMs: timeoutOrOptions }
      : timeoutOrOptions;
    const maxConcurrentRequests = options.maxConcurrentRequests
      ?? DEFAULT_ELECTRUM_MAX_CONCURRENT_REQUESTS;
    if (!Number.isInteger(maxConcurrentRequests) || maxConcurrentRequests < 1) {
      throw new Error('Electrum concurrency must be a positive integer.');
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const reconnectDelayMs = options.reconnectDelayMs ?? 500;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('Electrum timeout must be a positive number.');
    }
    if (!Number.isFinite(reconnectDelayMs) || reconnectDelayMs < 0) {
      throw new Error('Electrum reconnect delay must be a non-negative number.');
    }
    this.servers = [...servers].sort((a, b) => a.priority - b.priority);
    this.timeoutMs = timeoutMs;
    this.maxConcurrentRequests = maxConcurrentRequests;
    this.reconnectDelayMs = reconnectDelayMs;
  }

  getRequestMetrics(): ElectrumRequestMetrics {
    return { ...this.requestMetrics };
  }

  resetRequestMetrics(): void {
    this.requestMetrics = {
      totalRequests: 0,
      successfulRequests: 0,
      failedRequests: 0,
      peakInFlight: this.activeRequests,
      maxQueueDepth: this.requestQueue.length,
      totalQueueWaitMs: 0,
    };
  }

  get currentServerUrl() {
    const server = this.servers[this.currentServerIndex];
    if (!server) {
      throw new Error('No ElectrumX server configured.');
    }

    return `${server.protocol}://${server.host}:${server.port}`;
  }

  async connect() {
    this.reconnectEnabled = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connectPromise) {
      await this.connectPromise;
      return;
    }

    if (this.connected) {
      return;
    }

    const pendingConnect = this.connectToAvailableServer(this.lifetime);
    this.connectPromise = pendingConnect;

    try {
      await pendingConnect;
    } finally {
      if (this.connectPromise === pendingConnect) {
        this.connectPromise = null;
      }
    }
  }

  private async connectToAvailableServer(lifetime: number) {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < this.servers.length; attempt += 1) {
      const attemptedServerUrl = this.currentServerUrl;
      const { signal } = this.session;
      try {
        await this.openSocket(attemptedServerUrl, signal);
        signal.throwIfAborted();
        const serverVersion = await this.requestRaw<unknown>(
          'server.version',
          ['Nito-Mobile-Wallet', ELECTRUM_PROTOCOL_VERSION],
        );
        signal.throwIfAborted();
        if (
          !Array.isArray(serverVersion)
          || typeof serverVersion[0] !== 'string'
          || typeof serverVersion[1] !== 'string'
        ) {
          throw new Error('ElectrumX returned an invalid server.version response.');
        }
        // Never send wallet script hashes before authenticating the network,
        // including on failover and when connecting to a custom endpoint.
        const features = await this.requestRaw('server.features');
        signal.throwIfAborted();
        if (!isRecord(features) || features.genesis_hash !== NITO_MAINNET_GENESIS_HASH) {
          throw new ElectrumInvalidResponseError('server.features', 'unexpected genesis hash');
        }
        this.networkVerified = true;
        this.manySupported = features.nito_scripthash_subscribe_many === SUBSCRIPTION_BATCH_SIZE;
        const header = validateHeader(
          await this.requestRaw<unknown>('blockchain.headers.subscribe', []),
        );
        signal.throwIfAborted();
        this.blockHeight = header.height;
        this.blockHeaderFingerprint = header.hex ?? '';
        this.tipRevision++;
        await this.restoreScripthashSubscriptions(signal);
        signal.throwIfAborted();
        this.connected = true;
        const reconnected = this.hasConnectedBefore;
        this.hasConnectedBefore = true;
        this.emitConnectionState({
          connected: true,
          serverUrl: attemptedServerUrl,
          reconnected,
        });
        return;
      } catch (caught) {
        // A caller may already have disconnected and started a new handshake.
        if (lifetime !== this.lifetime) throw caught;
        const failure = caught instanceof Error ? caught : new Error('ElectrumX connection failed.');
        lastError = new Error(`ElectrumX server unavailable: ${attemptedServerUrl}. ${failure.message}`);
        if (!signal.aborted) this.closeSocket(lastError);
        this.currentServerIndex = (this.currentServerIndex + 1) % this.servers.length;
      }
    }

    throw lastError || new Error('Tous les serveurs ElectrumX sont indisponibles.');
  }

  disconnect(reason: Error = new Error('ElectrumX connection closed.')) {
    this.lifetime++;
    this.connectPromise = null;
    this.reconnectEnabled = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closeSocket(reason);
  }

  private closeSocket(reason: Error) {
    const socket = this.socket;
    this.socket = null;
    this.networkVerified = false;
    this.connected = false;
    this.generation++;
    const error = reason instanceof ElectrumSessionUnhealthyError
      ? reason
      : new ElectrumSessionUnhealthyError(reason);
    this.session.abort(error);
    this.session = new AbortController();
    // Drop unacknowledged watches synchronously: their rejected promises can
    // settle after the next handshake starts, especially for queued batches.
    for (const unsubscribe of this.pendingWatches) unsubscribe();
    this.pendingWatches.clear();
    // A replacement socket must not wait for batches retrying on the old one.
    this.subscriptionBatch = undefined;
    this.subscriptionLimiter = createConcurrencyLimiter(SUBSCRIPTION_BATCH_CONCURRENCY);
    this.manySupported = false;
    this.rejectOutstandingRequests(error);
    socket?.close();
  }

  // A working handshake alone does not mean that address reads are usable.
  // Reset the backoff only after a complete, validated synchronization.
  confirmWalletSync() {
    this.reconnectAttempt = 0;
  }

  rejectWalletScan(cause: Error) {
    if (this.connected) this.markSessionUnhealthy(new ElectrumSessionUnhealthyError(cause));
  }

  private markSessionUnhealthy(reason: ElectrumSessionUnhealthyError) {
    const wasConnected = this.connected;
    this.closeSocket(reason);
    if (this.servers.length > 1) {
      this.currentServerIndex = (this.currentServerIndex + 1) % this.servers.length;
    }
    if (wasConnected) {
      this.emitConnectionState({
        connected: false,
        serverUrl: this.currentServerUrl,
        reconnected: false,
        error: reason,
      });
    }
    this.scheduleReconnect();
  }

  private hasLiveObservers() {
    return this.connectionStateListeners.size > 0
      || this.blockHeightListeners.size > 0
      || this.scripthashListeners.size > 0;
  }

  private scheduleReconnect() {
    if (
      !this.reconnectEnabled
      || !this.hasLiveObservers()
      || this.reconnectTimer
      || this.connected
      || this.connectPromise
    ) {
      return;
    }
    const delayMs = Math.min(
      ELECTRUM_RECONNECT_MAX_DELAY_MS,
      this.reconnectDelayMs * (2 ** Math.min(this.reconnectAttempt, 5)),
    );
    this.reconnectAttempt += 1;
    const lifetime = this.lifetime;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // Initial subscriptions may all have rejected since the socket closed.
      if (lifetime !== this.lifetime || !this.hasLiveObservers()) return;
      void this.connect().catch((caught) => {
        if (lifetime !== this.lifetime) return;
        const error = caught instanceof Error ? caught : new Error(String(caught));
        this.emitConnectionState({
          connected: false,
          serverUrl: this.currentServerUrl,
          reconnected: false,
          error,
        });
        this.scheduleReconnect();
      });
    }, delayMs);
  }

  private emitConnectionState(state: ElectrumConnectionState) {
    this.connectionStateListeners.forEach((listener) => listener(state));
  }

  subscribeConnectionState(listener: ConnectionStateListener) {
    this.connectionStateListeners.add(listener);
    if (!this.connected && this.hasConnectedBefore) {
      this.scheduleReconnect();
    }
    return () => {
      this.connectionStateListeners.delete(listener);
    };
  }

  private async restoreScripthashSubscriptions(signal: AbortSignal) {
    const scripthashes = [...this.scripthashListeners.keys()];
    const windowSize = this.groupedSubscriptions
      ? SUBSCRIPTION_BATCH_SIZE * SUBSCRIPTION_BATCH_CONCURRENCY
      : this.maxConcurrentRequests;
    for (let offset = 0; offset < scripthashes.length; offset += windowSize) {
      signal.throwIfAborted();
      const batch = scripthashes.slice(offset, offset + windowSize);
      await Promise.all(batch.map(async (hash) => {
        const watch = this.scripthashListeners.get(hash);
        if (!watch) return;
        const before = watch.notification;
        const status = await this.subscriptionStatus(hash, true);
        signal.throwIfAborted();
        if (watch.notification === before) {
          watch.listeners.forEach((listener) => listener(status, true));
        }
      }));
    }
  }

  private rejectOutstandingRequests(reason: Error) {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(reason);
    }

    this.pending.clear();
    for (const request of this.requestQueue.splice(0)) {
      this.recordFailedRequest();
      request.reject(reason);
    }
  }

  async request<T>(method: string, params: unknown[] = []) {
    const lifetime = this.lifetime;
    if (!this.connected || this.connectPromise) await this.connect();
    if (!this.connected || lifetime !== this.lifetime) {
      throw new ElectrumSessionUnhealthyError('ElectrumX connection changed.');
    }
    const { signal } = this.session;
    let lastError: unknown;

    for (let attempt = 1; attempt <= ELECTRUM_REQUEST_MAX_ATTEMPTS; attempt += 1) {
      signal.throwIfAborted();
      try {
        const value = await this.requestRaw<T>(method, params);
        signal.throwIfAborted();
        return value;
      } catch (caught) {
        signal.throwIfAborted();
        lastError = caught;
        if (method === SUBSCRIBE_MANY && caught instanceof ElectrumRpcError && caught.code === -32601) {
          throw caught;
        }
        if (
          method === 'blockchain.transaction.get'
          && isElectrumTransactionNotFoundError(caught)
        ) {
          throw caught;
        }
        if (!this.connected || caught instanceof ElectrumSessionUnhealthyError) {
          throw caught;
        }
        if (attempt < ELECTRUM_REQUEST_MAX_ATTEMPTS) {
          await new Promise<void>((resolve, reject) => {
            const cancel = () => {
              clearTimeout(timer);
              reject(signal.reason);
            };
            const timer = setTimeout(() => {
              signal.removeEventListener('abort', cancel);
              resolve();
            }, ELECTRUM_REQUEST_RETRY_DELAY_MS * attempt);
            signal.addEventListener('abort', cancel, { once: true });
          });
        }
      }
    }

    const unhealthyError = new ElectrumSessionUnhealthyError(lastError);
    this.markSessionUnhealthy(unhealthyError);
    throw unhealthyError;
  }

  async getAddressBalance(address: string): Promise<ElectrumBalance> {
    const scripthash = addressToElectrumScripthash(address);
    const balance = validateBalance(
      await this.request<unknown>(
        'blockchain.scripthash.get_balance',
        [scripthash],
      ),
    );
    const totalSats = balance.confirmed + balance.unconfirmed;
    if (!Number.isSafeInteger(totalSats) || totalSats < 0) {
      throw new ElectrumInvalidResponseError(
        'blockchain.scripthash.get_balance',
        'aggregate balance exceeds the safe integer range',
      );
    }

    return {
      confirmedSats: balance.confirmed,
      unconfirmedSats: balance.unconfirmed,
      totalSats,
    };
  }

  async getAddressUtxos(address: string): Promise<ElectrumUtxo[]> {
    const scripthash = addressToElectrumScripthash(address);
    const utxos = validateUtxos(
      await this.request<unknown>(
        'blockchain.scripthash.listunspent',
        [scripthash],
      ),
    );

    return utxos.map((utxo) => ({
      txid: utxo.tx_hash,
      vout: utxo.tx_pos,
      valueSats: utxo.value,
      height: utxo.height,
      address,
      confirmations: utxo.height > 0 && this.blockHeight > 0 ? Math.max(0, this.blockHeight - utxo.height + 1) : 0,
    }));
  }

  async getAddressHistory(address: string): Promise<ElectrumHistoryEntry[]> {
    const scripthash = addressToElectrumScripthash(address);
    const history = validateHistory(
      await this.request<unknown>('blockchain.scripthash.get_history', [scripthash]),
    );

    return history.map((entry) => ({
      txid: entry.tx_hash, height: entry.height, address, networkObserved: true,
    }));
  }

  private async subscribeOne(hash: string, restoring: boolean) {
    // At reconnect the handshake is waiting on this restore; do not await connect().
    const status = restoring
      ? await this.requestRaw(SUBSCRIBE, [hash])
      : await this.request(SUBSCRIBE, [hash]);
    if (!isSubscriptionStatus(status)) {
      throw new ElectrumInvalidResponseError(SUBSCRIBE, 'invalid subscription status');
    }
    return status;
  }

  private async subscribeMany(hashes: string[], restoring: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.groupedSubscriptions && hashes.length > 1) {
      try {
        const rows = restoring
          ? await this.requestRaw(SUBSCRIBE_MANY, [hashes])
          : await this.request(SUBSCRIBE_MANY, [hashes]);
        if (!Array.isArray(rows) || rows.length !== hashes.length) {
          throw new ElectrumInvalidResponseError(SUBSCRIBE_MANY, 'unexpected status count');
        }
        return rows.map((row: unknown, index) => {
          if (!isRecord(row) || row.scripthash !== hashes[index] || !isSubscriptionStatus(row.status)) {
            throw new ElectrumInvalidResponseError(SUBSCRIBE_MANY, 'invalid or misplaced subscription status');
          }
          return row.status;
        });
      } catch (error) {
        signal.throwIfAborted();
        // Only method-not-found proves a legacy peer. Never mask malformed results.
        if (!(error instanceof ElectrumRpcError && error.code === -32601)) throw error;
        this.manySupported = false;
      }
    }
    return Promise.all(hashes.map(hash => this.subscribeOne(hash, restoring)));
  }

  private async subscriptionStatus(hash: string, restoring = false) {
    if (!this.groupedSubscriptions) return this.subscribeOne(hash, restoring);
    // Collect one HD burst synchronously, before the limiter's first microtask.
    if (!this.subscriptionBatch || this.subscriptionBatch.hashes.length === SUBSCRIPTION_BATCH_SIZE) {
      const hashes: string[] = [];
      const { signal } = this.session;
      const response = this.subscriptionLimiter.run(() => {
        if (this.subscriptionBatch?.hashes === hashes) this.subscriptionBatch = undefined;
        return this.subscribeMany(hashes, restoring, signal);
      });
      this.subscriptionBatch = { hashes, response };
    }
    const { hashes, response } = this.subscriptionBatch;
    const existing = hashes.indexOf(hash);
    const index = existing >= 0 ? existing : hashes.push(hash) - 1;
    return (await response)[index]!;
  }

  async subscribeAddressStatus(
    address: string,
    listener: (status: string | null, address: string, restored?: boolean) => void,
  ) {
    const scripthash = addressToElectrumScripthash(address);
    // Wait for feature negotiation before installing a new watch so that it
    // cannot also be picked up by the reconnect replay.
    const lifetime = this.lifetime;
    if (!this.connected || this.connectPromise) await this.connect();
    if (!this.connected || lifetime !== this.lifetime) {
      throw new ElectrumSessionUnhealthyError('ElectrumX connection changed.');
    }
    const { signal } = this.session;
    const wrappedListener: ScripthashStatusListener = (status, restored) => {
      if (restored) listener(status, address, true);
      else listener(status, address);
    };
    const watch: ScripthashWatch = this.scripthashListeners.get(scripthash) ?? { listeners: new Set() };
    const before = watch.notification;
    watch.listeners.add(wrappedListener);
    this.scripthashListeners.set(scripthash, watch);

    const unsubscribe = () => {
      watch.listeners.delete(wrappedListener);
      if (!watch.listeners.size && this.scripthashListeners.get(scripthash) === watch) {
        this.scripthashListeners.delete(scripthash);
      }
    };

    this.pendingWatches.add(unsubscribe);
    try {
      const status = await this.subscriptionStatus(scripthash);
      signal.throwIfAborted();
      // A newer notification (including null) supersedes a delayed batch response.
      const latest = watch.notification;
      return { status: latest && latest !== before ? latest.status : status, unsubscribe };
    } catch (error) {
      unsubscribe();
      throw error;
    } finally {
      this.pendingWatches.delete(unsubscribe);
    }
  }

  async broadcastTransaction(txHex: string, expectedTxid?: string) {
    if (!isTransactionHex(txHex)) {
      throw new Error('Cannot broadcast an invalid transaction payload.');
    }
    if (expectedTxid !== undefined && !isTxid(expectedTxid)) {
      throw new Error('Cannot broadcast a transaction with an invalid local txid.');
    }
    const reportedTxid = await this.request<unknown>('blockchain.transaction.broadcast', [txHex]);
    if (!isTxid(reportedTxid)) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.broadcast',
        'txid must be 64 hexadecimal characters',
      );
    }
    if (
      expectedTxid !== undefined
      && reportedTxid.toLowerCase() !== expectedTxid.toLowerCase()
    ) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.broadcast',
        'the server txid does not match the locally signed transaction',
      );
    }
    return expectedTxid?.toLowerCase() ?? reportedTxid.toLowerCase();
  }

  async getTransactionHex(txid: string) {
    if (!isTxid(txid)) {
      throw new Error('Cannot request a transaction with an invalid txid.');
    }
    const transactionHex = await this.request<unknown>('blockchain.transaction.get', [txid]);
    if (!isTransactionHex(transactionHex)) {
      throw new ElectrumInvalidResponseError(
        'blockchain.transaction.get',
        `transaction ${txid} is not valid hexadecimal data`,
      );
    }
    return transactionHex.toLowerCase();
  }

  async getVerboseTransaction(txid: string) {
    if (!isTxid(txid)) {
      throw new Error('Cannot request a transaction with an invalid txid.');
    }
    const transaction = await this.request<unknown>('blockchain.transaction.get', [txid, true]);
    return validateVerboseTransaction(transaction, txid);
  }

  subscribeBlockHeight(listener: BlockHeightListener) {
    this.blockHeightListeners.add(listener);
    return () => {
      this.blockHeightListeners.delete(listener);
    };
  }

  private openSocket(url: string, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url);
      let settled = false;
      const settle = () => {
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
      };
      const cancel = () => {
        if (settled) return;
        settle();
        reject(signal.reason);
        socket.close();
      };
      const retire = (reason: unknown) => {
        if (this.socket !== socket) return;
        const error = new ElectrumSessionUnhealthyError(reason);
        // During the handshake, connectToAvailableServer owns failover.
        if (this.connected) this.markSessionUnhealthy(error);
        else this.closeSocket(error);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settle();
        socket.close();
        reject(new Error(`Timeout ElectrumX: ${url}`));
      }, this.timeoutMs);
      signal.addEventListener('abort', cancel, { once: true });

      socket.onopen = () => {
        if (settled) {
          socket.close();
          return;
        }
        settle();
        this.socket = socket;
        resolve();
      };

      socket.onerror = () => {
        const error = new Error(`ElectrumX WebSocket error: ${url}`);
        if (settled) return retire(error);
        settle();
        socket.close();
        reject(error);
      };

      socket.onclose = () => {
        if (!settled) {
          settle();
          reject(new Error(`ElectrumX WebSocket closed during connection: ${url}`));
          return;
        }
        retire(new Error('ElectrumX connection closed unexpectedly.'));
      };

      socket.onmessage = (event) => {
        if (this.socket !== socket) return;
        try {
          this.handleMessage(event.data);
        } catch (caught) {
          retire(caught);
        }
      };
    });
  }

  private requestRaw<T = unknown>(method: string, params: unknown[] = []) {
    this.requestMetrics = {
      ...this.requestMetrics,
      totalRequests: this.requestMetrics.totalRequests + 1,
    };

    return new Promise<T>((resolve, reject) => {
      const queued: QueuedRequest = {
        queuedAt: Date.now(),
        run: () => this.sendRequestRaw<T>(method, params),
        resolve: (value) => resolve(value as T),
        reject,
      };
      this.requestQueue.push(queued);
      this.requestMetrics = {
        ...this.requestMetrics,
        maxQueueDepth: Math.max(
          this.requestMetrics.maxQueueDepth,
          Math.max(0, this.requestQueue.length - Math.max(0, this.maxConcurrentRequests - this.activeRequests)),
        ),
      };
      this.drainRequestQueue();
    });
  }

  private drainRequestQueue() {
    while (this.activeRequests < this.maxConcurrentRequests && this.requestQueue.length > 0) {
      const queued = this.requestQueue.shift();
      if (!queued) return;
      this.activeRequests += 1;
      this.requestMetrics = {
        ...this.requestMetrics,
        peakInFlight: Math.max(this.requestMetrics.peakInFlight, this.activeRequests),
        totalQueueWaitMs: this.requestMetrics.totalQueueWaitMs + Math.max(0, Date.now() - queued.queuedAt),
      };
      void queued.run()
        .then((value) => {
          this.requestMetrics = {
            ...this.requestMetrics,
            successfulRequests: this.requestMetrics.successfulRequests + 1,
          };
          queued.resolve(value);
        })
        .catch((error: unknown) => {
          this.recordFailedRequest();
          queued.reject(error instanceof Error ? error : new Error(String(error)));
        })
        .finally(() => {
          this.activeRequests -= 1;
          this.drainRequestQueue();
        });
    }
  }

  private recordFailedRequest() {
    this.requestMetrics = {
      ...this.requestMetrics,
      failedRequests: this.requestMetrics.failedRequests + 1,
    };
  }

  private sendRequestRaw<T = unknown>(method: string, params: unknown[] = []) {
    const socket = this.socket;
    if (!socket) {
      return Promise.reject(new Error('ElectrumX not connected.'));
    }

    return new Promise<T>((resolve, reject) => {
      const id = this.requestId;
      this.requestId += 1;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout ElectrumX: ${method}`));
      }, this.timeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      try {
        socket.send(JSON.stringify({ jsonrpc: '2.0', method, params, id }));
      } catch (caught) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(caught instanceof Error ? caught : new Error(String(caught)));
      }
    });
  }

  private handleMessage(raw: string) {
    const message = JSON.parse(raw) as JsonRpcResponse;

    if (this.socket && !this.networkVerified && message.method !== undefined) {
      throw new ElectrumInvalidResponseError('server.features', 'notification before network verification');
    }

    if (message.method === 'blockchain.headers.subscribe') {
      if (!Array.isArray(message.params) || message.params.length < 1) {
        throw new ElectrumInvalidResponseError(
          'blockchain.headers.subscribe',
          'notification parameters are missing',
        );
      }
      const header = validateHeader(message.params[0]);
      const previousHeight = this.blockHeight;
      const previousFingerprint = this.blockHeaderFingerprint;
      const nextHeight = header.height;
      const nextFingerprint = header.hex ?? previousFingerprint;
      this.blockHeight = nextHeight;
      this.blockHeaderFingerprint = nextFingerprint;

      if (
        nextHeight !== previousHeight
        || (
          nextHeight === previousHeight
          && previousFingerprint !== ''
          && nextFingerprint !== previousFingerprint
        )
      ) {
        this.tipRevision++;
        this.blockHeightListeners.forEach((listener) => listener(nextHeight, previousHeight));
      }
      return;
    }

    if (message.method === SUBSCRIBE) {
      const [scripthash, status] = Array.isArray(message.params) ? message.params : [];

      if (message.error != null || message.id != null || 'result' in message
        || message.params?.length !== 2 || typeof scripthash !== 'string'
        || !/^[0-9a-f]{64}$/u.test(scripthash) || !isSubscriptionStatus(status)) {
        throw new ElectrumInvalidResponseError(
          SUBSCRIBE,
          'notification must contain a scripthash and a 64-character hexadecimal status or null',
        );
      }
      const watch = this.scripthashListeners.get(scripthash);
      if (watch) {
        watch.notification = { status };
        watch.listeners.forEach((listener) => listener(status));
      }

      return;
    }

    if (typeof message.id !== 'number') {
      return;
    }

    const request = this.pending.get(message.id);
    if (!request) {
      return;
    }

    clearTimeout(request.timer);
    this.pending.delete(message.id);

    if (message.error != null) {
      if (!isRecord(message.error) || typeof message.error.message !== 'string'
        || !Number.isInteger(message.error.code)) {
        request.reject(new ElectrumInvalidResponseError('JSON-RPC', 'invalid error object'));
        return;
      }
      request.reject(new ElectrumRpcError(
        message.error.message || `ElectrumX error ${message.error.code || ''}`.trim(),
        message.error.code,
      ));
      return;
    }

    request.resolve(message.result);
  }
}
