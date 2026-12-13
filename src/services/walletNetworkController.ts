import {
  ElectrumInvalidResponseError,
  ElectrumSessionUnhealthyError,
  type NitoElectrumClient,
} from '../network/electrum';
import type { NetworkState, Wallet } from '../ui/types';
import { cryptoForWallet } from '../wallet/walletIdentity';
import {
  scanTransparentWallet,
  TransparentScanIncompleteError,
  type HdScanRequirement,
  type TransparentWalletSnapshot,
} from '../wallet/transparentScan';
import { pendingRefreshAddresses } from '../wallet/pendingRefresh';
import {
  buildHistoryExportBatch,
  type CachedTransactionOutput,
  type HistoryExportRecord,
} from './historyExport';
import type { OptionalCacheRead } from './cachePolicy';
import { createElectrumClient } from './electrumClientFactory';
import { renewTransparentSubscriptions } from './transparentSubscriptions';
import {
  DirtyRequestQueue,
  DirtySyncQueue,
  type DirtySyncOptions,
} from './syncDirtyQueue';
import {
  mergeWalletHistoryPublication,
  needsHistoryEnrichment,
  normalizeWalletHistory,
  type WalletHistoryPublicationMode,
} from './walletHistory';
import {
  WalletSessionGuard,
  type WalletSessionToken,
} from './walletSession';
import type {
  WalletHistoryCache,
  WalletSnapshotCache,
} from './walletHistoryDb';
import { userFacingErrorMessage } from './walletStorageError';

const COINBASE_MATURITY = 101;

export type WalletSyncOptions = DirtySyncOptions & {
  postBroadcastObservation?: boolean;
  recheckSubscriptions?: boolean;
};
export type WalletNetworkHistoryPublicationMode = WalletHistoryPublicationMode | 'replace';

export const createEmptyNetworkState = (): NetworkState => ({
  status: 'idle',
  snapshot: null,
  error: '',
  serverUrl: '',
  height: 0,
  fullHistoryEnabled: false,
});

export const mergeWalletNetworkPublication = (
  current: NetworkState,
  incoming: NetworkState,
  sameWallet = true,
  historyMode: WalletNetworkHistoryPublicationMode = 'partial',
): NetworkState => {
  if (!sameWallet || !current.snapshot || !incoming.snapshot) {
    return incoming;
  }

  return {
    ...incoming,
    snapshot: {
      ...incoming.snapshot,
      history: historyMode === 'replace'
        ? normalizeWalletHistory([...incoming.snapshot.history])
        : mergeWalletHistoryPublication(
            current.snapshot.history,
            incoming.snapshot.history,
            historyMode,
          ),
    },
  };
};

export const toQuickWalletSnapshot = (
  snapshot: TransparentWalletSnapshot,
): TransparentWalletSnapshot => {
  const spendableUtxos = snapshot.utxos.filter((utxo) => (
    utxo.confirmations >= COINBASE_MATURITY
    || (utxo.confirmations > 0 && utxo.isCoinbase === false)
  ));
  const currentUtxoTxids = new Set(spendableUtxos.map((utxo) => utxo.txid));
  const immatureCoinbaseUtxos = snapshot.utxos.filter((utxo) => (
    utxo.isCoinbase === true
    && utxo.confirmations > 0
    && utxo.confirmations < COINBASE_MATURITY
  ));
  const keepCurrentUtxoHistory = (history: TransparentWalletSnapshot['history']) =>
    normalizeWalletHistory(history.filter((entry) => currentUtxoTxids.has(entry.txid)));
  const stripAddressHistory = (address: TransparentWalletSnapshot['addresses'][number]) => ({
    ...address,
    history: keepCurrentUtxoHistory(address.history),
  });

  return {
    ...snapshot,
    spendableSats: spendableUtxos.reduce((total, utxo) => total + utxo.valueSats, 0),
    immatureCoinbaseSats: immatureCoinbaseUtxos.reduce((total, utxo) => total + utxo.valueSats, 0),
    immatureCoinbaseBlocksRemaining: immatureCoinbaseUtxos.length === 0
      ? 0
      : Math.min(...immatureCoinbaseUtxos.map((utxo) => COINBASE_MATURITY - utxo.confirmations)),
    history: keepCurrentUtxoHistory(snapshot.history),
    addresses: snapshot.addresses.map(stripAddressHistory),
    usedAddresses: snapshot.usedAddresses.map(stripAddressHistory),
    spendableAddresses: snapshot.spendableAddresses.map(stripAddressHistory),
  };
};

export const prepareWalletEntry = ({
  pendingNetwork,
  wallet,
  cachedNetwork,
  cachedHistory,
}: {
  pendingNetwork: ({ walletId: string } & WalletSnapshotCache) | null;
  wallet: Wallet;
  cachedNetwork?: WalletSnapshotCache | null;
  cachedHistory?: WalletHistoryCache | null;
}) => {
  const pendingPreload = pendingNetwork?.walletId === wallet.walletId ? pendingNetwork : null;
  const fullHistoryEnabled = (cachedHistory?.fullHistoryHeight ?? 0) > 0;
  const quickCachedSnapshot = cachedNetwork
    ? toQuickWalletSnapshot(cachedNetwork.snapshot)
    : null;
  const cachedQuickNetwork = cachedNetwork && quickCachedSnapshot
    ? {
        ...cachedNetwork,
        snapshot: fullHistoryEnabled
          ? {
              ...quickCachedSnapshot,
              history: normalizeWalletHistory([
                ...(cachedHistory?.history ?? []),
                ...quickCachedSnapshot.history,
              ]),
            }
          : quickCachedSnapshot,
      }
    : null;
  const preloaded = pendingPreload
    ? { ...pendingPreload, snapshot: toQuickWalletSnapshot(pendingPreload.snapshot) }
    : cachedQuickNetwork;

  return {
    pendingPreload,
    usedPreload: Boolean(preloaded),
    network: preloaded ? {
      status: 'syncing',
      snapshot: preloaded.snapshot,
      error: '',
      serverUrl: '',
      height: preloaded.height,
      fullHistoryEnabled,
    } satisfies NetworkState : { ...createEmptyNetworkState(), status: 'syncing' as const },
  };
};

export const canUseFreshHistoryCache = ({
  cacheReadFailed,
  cacheAlreadyFresh,
  hasSnapshot,
  heightUnchanged,
  options,
}: {
  cacheReadFailed: boolean;
  cacheAlreadyFresh: boolean;
  hasSnapshot: boolean;
  heightUnchanged: boolean;
  options: WalletSyncOptions;
}): boolean => (
  !cacheReadFailed
  && !options.force
  && !options.rescanGap
  && !options.recheckSubscriptions
  && cacheAlreadyFresh
  && hasSnapshot
  && heightUnchanged
);

export const prefetchWalletSnapshot = async (
  wallet: Wallet,
  client: NitoElectrumClient,
  issuedAddresses: readonly HdScanRequirement[] = [],
  isCurrent?: () => boolean,
): Promise<WalletSnapshotCache> => {
  await client.connect();
  const snapshot = await scanTransparentWallet({
    mnemonic: wallet.mnemonic,
    crypto: cryptoForWallet(wallet),
    electrum: client,
    gapLimit: 20,
    includeHistory: false,
    issuedAddresses,
    isCurrent,
  });
  if (!client.connected) {
    throw new ElectrumSessionUnhealthyError(
      new Error('ElectrumX connection closed before scan completion.'),
    );
  }
  return { snapshot, height: client.blockHeight };
};

export const enrichHistorySnapshot = async ({
  snapshot,
  pending,
  client,
  loadCachedOutputs,
  onCacheReadError,
  onProgress,
}: {
  snapshot: TransparentWalletSnapshot;
  pending: TransparentWalletSnapshot['history'];
  client: NitoElectrumClient;
  loadCachedOutputs?: (
    txids: readonly string[],
  ) => Promise<readonly CachedTransactionOutput[]>;
  onCacheReadError?: (caught: unknown) => void;
  onProgress: (done: number, total: number) => void;
}): Promise<{
  snapshot: TransparentWalletSnapshot;
  records: HistoryExportRecord[];
  outputs: CachedTransactionOutput[];
}> => {
  await client.connect();
  const { records, outputs } = await buildHistoryExportBatch({
    history: pending,
    walletAddresses: snapshot.addresses.map((address) => address.address),
    reader: client,
    loadCachedOutputs,
    onCacheReadError,
    onProgress,
  });
  if (!client.connected) {
    throw new ElectrumSessionUnhealthyError(
      new Error('ElectrumX connection closed before history enrichment completed.'),
    );
  }
  return { records, outputs, snapshot: mergeHistoryEnrichment(snapshot, records) };
};

export const mergeHistoryEnrichment = (
  snapshot: TransparentWalletSnapshot,
  records: readonly HistoryExportRecord[],
): TransparentWalletSnapshot => {
  const byTxid = new Map(records.map((record) => [record.txid, record]));
  const history = snapshot.history.map((entry) => {
    const record = byTxid.get(entry.txid);
    if (!record || !needsHistoryEnrichment(entry) || record.blockHeight !== entry.height) {
      return entry;
    }
    // Enrichment at the entry's own height is authoritative: it clears the
    // provisional mark carried over from a mempool sighting.
    return {
      ...entry,
      direction: record.direction,
      amountSats: record.amountSats,
      feeSats: record.feeSats,
      counterparty: record.counterparty,
      blockTime: record.blockTime ?? undefined,
      provisional: record.blockHeight > 0 ? undefined : entry.provisional,
    };
  });
  return { ...snapshot, history };
};

export const scanWalletNetwork = async ({
  wallet,
  currentNetwork,
  client,
  cacheReadFailed,
  options,
  onProgress,
  isCurrent,
  issuedAddresses,
}: {
  wallet: Wallet;
  currentNetwork: NetworkState;
  client: NitoElectrumClient;
  cacheReadFailed: boolean;
  options: WalletSyncOptions;
  onProgress: (done: number, total: number) => void;
  isCurrent: () => boolean;
  issuedAddresses: readonly HdScanRequirement[];
}): Promise<{ snapshot: TransparentWalletSnapshot; generation: number; height: number; revision: number }> => {
  const onlyAddresses = options.pendingOnly && currentNetwork.snapshot
    ? [...new Set([
        ...(options.onlyAddresses ?? []),
        ...pendingRefreshAddresses(currentNetwork.snapshot),
      ])]
    : options.onlyAddresses;
  let targeted = !options.rescanGap && !cacheReadFailed && onlyAddresses?.length
    ? onlyAddresses : undefined;
  const scan = async () => {
    const generation = client.connectionGeneration;
    const height = client.blockHeight;
    const revision = client.chainRevision;
    const snapshot = await scanTransparentWallet({
      mnemonic: wallet.mnemonic,
      crypto: cryptoForWallet(wallet),
      electrum: client,
      gapLimit: 20,
      includeHistory: true,
      previousSnapshot: currentNetwork.snapshot,
      onlyAddresses: targeted,
      onProgress,
      issuedAddresses,
      isCurrent,
    });
    if (!client.connected || client.connectionGeneration !== generation) {
      throw new ElectrumSessionUnhealthyError('ElectrumX connection changed during scan.');
    }
    return { snapshot, generation, height, revision };
  };

  try {
    return await scan();
  } catch (caught) {
    if (!(caught instanceof ElectrumSessionUnhealthyError) || !isCurrent()) throw caught;
    await client.connect();
    if (!isCurrent()) throw caught;
    // The replacement server may have missed changes on any address.
    targeted = undefined;
    return scan();
  }
};

type WalletNetworkSyncPorts = {
  controller: WalletNetworkController;
  getWallet: () => Wallet | null;
  getNetwork: () => NetworkState;
  getClient: () => NitoElectrumClient | null;
  setClient: (client: NitoElectrumClient) => void;
  actionPending: () => boolean;
  readHistoryCache: (walletId: string) => Promise<OptionalCacheRead<WalletHistoryCache>>;
  readHdAddressRequirements: (walletId: string) => Promise<readonly HdScanRequirement[]>;
  saveHistory: (
    walletId: string,
    history: TransparentWalletSnapshot['history'],
    height: number,
    historyMode: WalletHistoryPublicationMode,
  ) => Promise<void>;
  saveSnapshot: (
    walletId: string,
    snapshot: TransparentWalletSnapshot,
    height: number,
  ) => Promise<void>;
  publishNetwork: (
    network: NetworkState,
    historyMode?: WalletHistoryPublicationMode,
  ) => void;
  setError: (message: string) => void;
  setHistorySyncing: (syncing: boolean) => void;
  setHistoryProgress: (progress: { done: number; total: number } | null) => void;
  setBalanceRefreshing: (refreshing: boolean) => void;
  finishSync: () => void;
  messages: {
    noActiveWallet: string;
    networkUnavailable: string;
    walletStorageUnavailable: string;
  };
};

export const synchronizeWalletNetwork = async (
  ports: WalletNetworkSyncPorts,
  includeHistory = false,
  options: WalletSyncOptions = {},
): Promise<void> => {
  const activeWallet = ports.getWallet();
  const currentNetwork = ports.getNetwork();
  const publishNetwork = (
    incoming: NetworkState,
    historyMode: WalletHistoryPublicationMode = 'partial',
  ) => {
    const merged = mergeWalletNetworkPublication(
      ports.getNetwork(),
      incoming,
      true,
      historyMode,
    );
    if (historyMode === 'authoritative') {
      ports.publishNetwork(merged, historyMode);
    } else {
      ports.publishNetwork(merged);
    }
  };
  if (!activeWallet) {
    ports.setError(ports.messages.noActiveWallet);
    return;
  }
  const session = ports.controller.sessions.capture(activeWallet.walletId);
  if (!session) return;
  if ((ports.actionPending() && !options.force) || !ports.controller.startSync()) return;
  if (!includeHistory) ports.setBalanceRefreshing(true);

  try {
    const client = ports.getClient() ?? createElectrumClient();
    ports.setClient(client);
    await client.connect();
    let serverUrl = client.currentServerUrl;
    let generation = client.connectionGeneration;
    const requireConnectedSession = () => {
      if (!client.connected || generation !== client.connectionGeneration) {
        throw new ElectrumSessionUnhealthyError(
          new Error('ElectrumX connection closed before synchronization completed.'),
        );
      }
    };
    if (!ports.controller.isCurrent(session)) return;
    let knownHeight = client.blockHeight;
    const cacheRead = await ports.readHistoryCache(activeWallet.walletId);
    const issuedAddresses = await ports.readHdAddressRequirements(activeWallet.walletId);
    const cacheReadFailed = cacheRead.status === 'failed';
    const cache = cacheRead.status === 'hit'
      ? cacheRead.value
      : { history: [], fullHistoryHeight: 0 };
    if (!ports.controller.isCurrent(session)) return;
    if (ports.getNetwork().serverUrl !== serverUrl) {
      publishNetwork({
        ...ports.getNetwork(),
        serverUrl,
      });
    }
    // Complete history is a product invariant: every successful wallet sync
    // refreshes or reuses an authoritative history instead of opting out.
    ports.setHistorySyncing(true);
    const cacheAlreadyFresh = (
      !cacheReadFailed
      && knownHeight > 0
      && cache.fullHistoryHeight === knownHeight
    );
    const heightUnchanged = (
      knownHeight > 0
      && currentNetwork.height === knownHeight
      && Boolean(currentNetwork.snapshot)
    );

    // Persisted quick snapshots omit per-address history and cannot prove that
    // the same-height mempool or even the selected server is unchanged.
    const live = currentNetwork.status === 'connected'
      && currentNetwork.snapshot
      && ports.controller.covers(client, currentNetwork.snapshot)
      && issuedAddresses.every((requirement) => currentNetwork.snapshot!.addresses.some((row) =>
        row.accountKey === requirement.accountKey && row.branch === requirement.branch
        && row.index === requirement.highestIssuedIndex));
    if (live && canUseFreshHistoryCache({
      cacheReadFailed,
      cacheAlreadyFresh,
      hasSnapshot: Boolean(currentNetwork.snapshot),
      heightUnchanged,
      options,
    }) && currentNetwork.snapshot) {
      requireConnectedSession();
      if (!ports.controller.isCurrent(session)) return;
      const snapshot = {
        ...currentNetwork.snapshot,
        history: normalizeWalletHistory([...cache.history, ...currentNetwork.snapshot.history]),
      };
      const nextNetwork: NetworkState = {
        ...currentNetwork,
        status: 'connected',
        snapshot,
        error: '',
        serverUrl,
        height: knownHeight,
        fullHistoryEnabled: true,
      };
      await ports.saveSnapshot(activeWallet.walletId, toQuickWalletSnapshot(snapshot), knownHeight);
      if (!ports.controller.isCurrent(session)) return;
      requireConnectedSession();
      publishNetwork(nextNetwork);
      return;
    }

    if (!ports.controller.isCurrent(session)) return;
    if (!options.silent) {
      publishNetwork({
        ...ports.getNetwork(),
        status: 'syncing',
        error: '',
        serverUrl,
        height: Math.max(ports.getNetwork().height, knownHeight),
        fullHistoryEnabled: true,
      });
    }
    const onProgress = (done: number, total: number) => {
      if (ports.controller.isCurrent(session)) {
        ports.setHistoryProgress({ done, total });
      }
    };
    if (live && options.recheckSubscriptions) renewTransparentSubscriptions(client);
    const result = await scanWalletNetwork({
      wallet: activeWallet,
      currentNetwork,
      client,
      cacheReadFailed,
      options: live && !options.recheckSubscriptions ? options : { ...options, rescanGap: true },
      onProgress,
      isCurrent: () => ports.controller.isCurrent(session),
      issuedAddresses,
    });
    if (!ports.controller.isCurrent(session)) return;
    generation = result.generation;
    requireConnectedSession();
    knownHeight = result.height;
    serverUrl = client.currentServerUrl;
    let { snapshot } = result;
    // A targeted scan retains all untouched address rows. The aggregate is
    // complete, so an evicted or replaced transaction must not be unioned back.
    const historyMode: WalletHistoryPublicationMode = 'authoritative';
    const previousHistory = normalizeWalletHistory([
      ...cache.history,
      ...(ports.getNetwork().snapshot?.history ?? []),
    ]);
    const mergedHistory = mergeWalletHistoryPublication(
      previousHistory,
      snapshot.history,
      historyMode,
    );
    snapshot = { ...snapshot, history: mergedHistory };
    requireConnectedSession();
    await ports.saveHistory(activeWallet.walletId, mergedHistory, knownHeight, historyMode);
    if (!ports.controller.isCurrent(session)) return;
    requireConnectedSession();
    const nextNetwork: NetworkState = {
      status: 'connected',
      snapshot,
      error: '',
      serverUrl,
      height: knownHeight,
      fullHistoryEnabled: true,
    };
    await ports.saveSnapshot(activeWallet.walletId, toQuickWalletSnapshot(snapshot), knownHeight);
    if (!ports.controller.isCurrent(session)) return;
    requireConnectedSession();
    ports.controller.recordCoverage(client, snapshot);
    publishNetwork(nextNetwork, historyMode);
    if (client.chainRevision !== result.revision) {
      // A tip may have changed before the first React observer was bound.
      ports.controller.deferReconciliation();
    }
  } catch (caught) {
    if (!ports.controller.isCurrent(session)) return;
    const fallbackNetwork = ports.getNetwork();
    const client = ports.getClient();
    if (caught instanceof TransparentScanIncompleteError || caught instanceof ElectrumInvalidResponseError) {
      client?.rejectWalletScan(caught);
    } else if (caught instanceof ElectrumSessionUnhealthyError && client?.connected) {
      // A replacement socket became ready while the previous result was being saved.
      ports.controller.deferReconciliation();
    }
    const message = userFacingErrorMessage(
      caught,
      ports.messages.networkUnavailable,
      ports.messages.walletStorageUnavailable,
    );
    publishNetwork({
      status: 'error',
      snapshot: fallbackNetwork.snapshot,
      error: message,
      serverUrl: client?.currentServerUrl ?? fallbackNetwork.serverUrl,
      height: client?.blockHeight || fallbackNetwork.height || 0,
      fullHistoryEnabled: fallbackNetwork.fullHistoryEnabled,
    });
    // Keep network health truthful. Only the bounded observer reports the
    // transaction-specific failure, after its last read, not on every attempt.
    if (options.postBroadcastObservation) throw caught;
    ports.setError(message);
  } finally {
    if (ports.controller.isCurrent(session)) {
      ports.setHistorySyncing(false);
      ports.setHistoryProgress(null);
      if (!includeHistory) ports.setBalanceRefreshing(false);
      ports.finishSync();
    }
  }
};


export class WalletNetworkController {
  readonly sessions = new WalletSessionGuard();
  private readonly dirty = new DirtySyncQueue();
  private readonly dirtyEnrichment = new DirtyRequestQueue();
  private prefetchGeneration = 0;
  private coverage?: {
    client: NitoElectrumClient;
    generation: number;
    addresses: TransparentWalletSnapshot['addresses'];
  };

  covers(client: NitoElectrumClient, snapshot: TransparentWalletSnapshot): boolean {
    return this.coverage?.client === client
      && this.coverage.generation === client.connectionGeneration
      && this.coverage.addresses === snapshot.addresses;
  }

  recordCoverage(client: NitoElectrumClient, snapshot: TransparentWalletSnapshot): void {
    client.confirmWalletSync();
    this.coverage = { client, generation: client.connectionGeneration, addresses: snapshot.addresses };
  }

  private syncing = false;
  private enriching = false;

  beginWalletSession(walletId: string): WalletSessionToken {
    this.prefetchGeneration += 1;
    this.coverage = undefined;
    this.syncing = false;
    this.enriching = false;
    this.dirty.clear();
    this.dirtyEnrichment.clear();
    return this.sessions.begin(walletId);
  }

  cancel(): void {
    this.prefetchGeneration += 1;
    this.coverage = undefined;
    this.syncing = false;
    this.enriching = false;
    this.dirty.clear();
    this.dirtyEnrichment.clear();
    this.sessions.invalidate();
  }

  isCurrent(session: WalletSessionToken | null): session is WalletSessionToken {
    return this.sessions.isCurrent(session);
  }

  beginPrefetch(): number {
    this.prefetchGeneration += 1;
    return this.prefetchGeneration;
  }

  isCurrentPrefetch(generation: number): boolean {
    return generation === this.prefetchGeneration;
  }

  get syncInFlight(): boolean {
    return this.syncing;
  }

  get enrichmentInFlight(): boolean {
    return this.enriching;
  }

  startSync(): boolean {
    if (this.syncing) return false;
    this.syncing = true;
    return true;
  }

  startEnrichment(): boolean {
    if (this.enriching) return false;
    this.enriching = true;
    return true;
  }

  requestOrQueueEnrichment(requestEnrichment: () => void): void {
    this.dirtyEnrichment.request(
      this.enriching,
      requestEnrichment,
    );
  }

  finishEnrichment(requestEnrichment: () => void): boolean {
    this.enriching = false;
    return this.dirtyEnrichment.flush(false, requestEnrichment);
  }

  requestOrQueueSync(
    options: WalletSyncOptions,
    requestSync: (next: WalletSyncOptions) => void,
  ): void {
    this.dirty.request(options, this.syncing, requestSync);
  }

  finishSync(requestSync: (next: WalletSyncOptions) => void): boolean {
    this.syncing = false;
    return this.dirty.flush(false, requestSync);
  }

  deferReconciliation(): void {
    this.dirty.defer({ force: true, silent: true, rescanGap: true });
  }

  clearPendingSync(): void {
    this.dirty.clear();
  }
}
