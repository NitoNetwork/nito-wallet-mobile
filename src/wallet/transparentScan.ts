import type { ElectrumBalance, ElectrumHistoryEntry, ElectrumUtxo } from '../network/electrum';
import { ElectrumInvalidResponseError, ElectrumSessionUnhealthyError } from '../network/electrum';
import { createConcurrencyLimiter, mapWithConcurrency } from '../services/concurrency';
import { watchAddressStatus, type TransparentSubscriptionSource } from '../services/transparentSubscriptions';
import type {
  NitoWalletCryptoApi,
  TransparentScriptType as NativeTransparentScriptType,
} from '../native/nitoWalletCryptoContract';
import type { LanguageCode } from '../i18n';
import { formatNitoAmount } from '../i18n.amounts';
import {
  annotateCoinbaseMaturity,
  getImmatureCoinbaseSummary,
  isTransparentUtxoSpendable,
} from './coinbaseMaturity';
import {
  DEFAULT_HD_GAP_LIMIT,
  deriveHdPath,
  HD_ACCOUNT_TEMPLATES,
  type HdAccountKey,
  type HdBranch,
  type HdScanRequirement,
} from './hdAddress';

const DEFAULT_GAP_LIMIT = DEFAULT_HD_GAP_LIMIT;
const SCAN_BATCH_SIZE = DEFAULT_HD_GAP_LIMIT;
const ELECTRUM_READ_MAX_ATTEMPTS = 3;
const ELECTRUM_READ_RETRY_DELAY_MS = 100;
const SCAN_NETWORK_CONCURRENCY = 6;
const SCAN_COLLECTION_CONCURRENCY = 6;

export type { HdBranch, HdScanRequirement } from './hdAddress';
export type TransparentScriptType = NativeTransparentScriptType;

type AccountTemplate = {
  key: HdAccountKey;
  label: string;
  accountPath: string;
  scriptType: TransparentScriptType;
  spendable: boolean;
};

const ACCOUNT_TEMPLATES: AccountTemplate[] = HD_ACCOUNT_TEMPLATES.map((template) => ({
  ...template,
  spendable: true,
}));

export type DerivedAddress = {
  accountKey: HdAccountKey;
  accountLabel: string;
  accountPath: string;
  scriptType: TransparentScriptType;
  spendable: boolean;
  branch: HdBranch;
  index: number;
  path: string;
  address: string;
};

export type ScannedAddress = DerivedAddress & {
  balance: ElectrumBalance;
  utxos: ElectrumUtxo[];
  history: ElectrumHistoryEntry[];
  used: boolean;
};

export type TransparentWalletSnapshot = {
  confirmedSats: number;
  unconfirmedSats: number;
  balanceSats: number;
  spendableSats: number;
  immatureCoinbaseSats?: number;
  immatureCoinbaseBlocksRemaining?: number;
  utxos: ElectrumUtxo[];
  history: ElectrumHistoryEntry[];
  addresses: ScannedAddress[];
  usedAddresses: ScannedAddress[];
  spendableAddresses: ScannedAddress[];
  gapLimit: number;
  scannedAt: string;
};

export type ElectrumReader = Partial<TransparentSubscriptionSource> & {
  getAddressBalance(address: string): Promise<ElectrumBalance>;
  getAddressUtxos(address: string): Promise<ElectrumUtxo[]>;
  getAddressHistory(address: string): Promise<ElectrumHistoryEntry[]>;
  getTransactionHex?(txid: string): Promise<string>;
};

export type TransparentScanProgress = (done: number, total: number) => void;

type ElectrumScanOperation = 'history' | 'utxos';
type NetworkTaskRunner = <T>(task: () => Promise<T>) => Promise<T>;
type ScanControl = {
  check(): void;
  runNetworkTask: NetworkTaskRunner;
  fail(caught: unknown): void;
};

type ScanProgressTracker = {
  reserve(count: number): void;
  complete(): void;
  finish(): void;
};

const createScanProgressTracker = (
  onProgress?: TransparentScanProgress,
): ScanProgressTracker | undefined => {
  if (!onProgress) return undefined;
  let done = 0;
  let total = 0;

  return {
    reserve(count) {
      total += count;
      onProgress(done, total);
    },
    complete() {
      done += 1;
      onProgress(done, total);
    },
    finish() {
      onProgress(done, total);
    },
  };
};

const createScanControl = (
  electrum: ElectrumReader,
  concurrency: number,
  isCurrent?: () => boolean,
): ScanControl => {
  const generation = electrum.connectionGeneration;
  const limiter = createConcurrencyLimiter(concurrency);
  let failure: unknown;
  const check = () => {
    if (failure !== undefined) throw failure;
    if (isCurrent && !isCurrent()) throw new Error('Transparent wallet scan cancelled.');
    if (electrum.connected === false || electrum.connectionGeneration !== generation) {
      throw new ElectrumSessionUnhealthyError('Electrum connection changed during scan.');
    }
  };
  return {
    check,
    runNetworkTask: (task) => limiter.run(async () => {
      check();
      const result = await task();
      check();
      return result;
    }),
    fail(caught) {
      failure ??= caught;
    },
  };
};

const settleAll = async <T>(tasks: readonly Promise<T>[]): Promise<T[]> => {
  const settled = await Promise.allSettled(tasks);
  const failure = settled.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure) {
    throw failure.reason;
  }
  return settled.map((result) => (result as PromiseFulfilledResult<T>).value);
};

export class TransparentScanIncompleteError extends Error {
  readonly address: string;
  readonly operation: ElectrumScanOperation;
  readonly attempts: number;
  readonly originalError: Error;

  constructor({
    address,
    operation,
    attempts,
    cause,
  }: {
    address: string;
    operation: ElectrumScanOperation;
    attempts: number;
    cause: unknown;
  }) {
    super(`Transparent wallet scan incomplete: failed to read ${operation} for ${address}.`);
    this.name = 'TransparentScanIncompleteError';
    this.address = address;
    this.operation = operation;
    this.attempts = attempts;
    this.originalError = cause instanceof Error ? cause : new Error(String(cause));
  }
}

const waitBeforeElectrumRetry = (attempt: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ELECTRUM_READ_RETRY_DELAY_MS * attempt);
  });

const readElectrumWithRetry = async <T>({
  address,
  operation,
  check,
  read,
}: {
  address: string;
  operation: ElectrumScanOperation;
  check: () => void;
  read: () => Promise<T>;
}) => {
  let lastError: unknown;

  for (let attempt = 1; attempt <= ELECTRUM_READ_MAX_ATTEMPTS; attempt += 1) {
    check();
    try {
      return await read();
    } catch (caught) {
      check();
      if (caught instanceof ElectrumSessionUnhealthyError) {
        throw caught;
      }
      lastError = caught;
      if (attempt < ELECTRUM_READ_MAX_ATTEMPTS) {
        await waitBeforeElectrumRetry(attempt);
      }
    }
  }

  throw new TransparentScanIncompleteError({
    address,
    operation,
    attempts: ELECTRUM_READ_MAX_ATTEMPTS,
    cause: lastError,
  });
};

const deriveAddressBatch = async (
  mnemonic: string,
  template: AccountTemplate,
  branch: HdBranch,
  indices: number[],
  crypto: NitoWalletCryptoApi,
): Promise<DerivedAddress[]> => {
  const requests = indices.map((index) => ({
    path: deriveHdPath(template.key, branch, index),
    scriptType: template.scriptType,
  }));
  const derived = await crypto.deriveAddresses(mnemonic, requests);
  if (derived.length !== requests.length || requests.some((request, offset) =>
    derived[offset]?.path !== request.path || derived[offset]?.scriptType !== request.scriptType
  )) {
    throw new Error('Address derivation returned an incomplete or inconsistent batch.');
  }
  return derived.map((address, offset) => ({
    accountKey: template.key,
    accountLabel: template.label,
    accountPath: template.accountPath,
    scriptType: template.scriptType,
    spendable: template.spendable,
    branch,
    index: indices[offset]!,
    path: address.path,
    address: address.address,
  }));
};

const buildSnapshot = (addresses: ScannedAddress[], gapLimit: number): TransparentWalletSnapshot => {
  const usedAddresses = addresses.filter((address) => address.used);
  const spendableAddresses = usedAddresses.filter((address) => address.spendable);
  const spendableAddressSet = new Set(spendableAddresses.map((address) => address.address));
  const utxoMap = new Map<string, ElectrumUtxo>();
  const historyMap = new Map<string, ElectrumHistoryEntry>();

  for (const address of usedAddresses) {
    for (const utxo of address.utxos) {
      utxoMap.set(`${utxo.txid}:${utxo.vout}`, utxo);
    }

    for (const entry of address.history) {
      const existing = historyMap.get(entry.txid);
      if (!existing || entry.height > existing.height || (entry.height === existing.height && entry.address < existing.address)) {
        historyMap.set(entry.txid, entry);
      }
    }
  }

  const confirmedSats = addresses.reduce((total, address) => total + address.balance.confirmedSats, 0);
  const unconfirmedSats = addresses.reduce((total, address) => total + address.balance.unconfirmedSats, 0);
  const spendableSats = addresses
    .filter((address) => spendableAddressSet.has(address.address))
    .flatMap((address) => address.utxos)
    .filter(isTransparentUtxoSpendable)
    .reduce((total, utxo) => total + utxo.valueSats, 0);
  const immatureCoinbase = getImmatureCoinbaseSummary([...utxoMap.values()]);

  return {
    confirmedSats,
    unconfirmedSats,
    balanceSats: confirmedSats + unconfirmedSats,
    spendableSats,
    immatureCoinbaseSats: immatureCoinbase.amountSats,
    immatureCoinbaseBlocksRemaining: immatureCoinbase.blocksRemaining,
    utxos: [...utxoMap.values()],
    history: [...historyMap.values()].sort((a, b) => {
      if (a.height !== b.height) {
        return b.height - a.height;
      }

      return a.txid.localeCompare(b.txid);
    }),
    addresses,
    usedAddresses,
    spendableAddresses,
    gapLimit,
    scannedAt: new Date().toISOString(),
  };
};

export const deriveP2wpkhAddress = async (
  mnemonic: string,
  branch: HdBranch,
  index: number,
  crypto: NitoWalletCryptoApi,
): Promise<DerivedAddress> => {
  const bech32Template = ACCOUNT_TEMPLATES.find((template) => template.scriptType === 'p2wpkh');

  if (!bech32Template) {
    throw new Error('Bech32 configuration unavailable.');
  }

  const [derived] = await deriveAddressBatch(mnemonic, bech32Template, branch, [index], crypto);
  if (!derived) {
    throw new Error('Bech32 address derivation returned no result.');
  }
  return derived;
};


const hydrateLegacyUtxos = async (
  utxos: ElectrumUtxo[],
  electrum: ElectrumReader,
  runNetworkTask: NetworkTaskRunner,
) => {
  if (!electrum.getTransactionHex || utxos.length === 0) {
    return utxos;
  }

  return mapWithConcurrency(
    utxos,
    SCAN_COLLECTION_CONCURRENCY,
    async (utxo) => ({
      ...utxo,
      rawTx: await runNetworkTask(() => electrum.getTransactionHex!(utxo.txid)),
    }),
  );
};

const hasKnownActivity = (address: ScannedAddress) =>
  address.used || address.history.length > 0
  || address.utxos.length > 0 || address.balance.totalSats !== 0;

const scanDerivedAddressUnchecked = async (
  derived: DerivedAddress,
  electrum: ElectrumReader,
  includeHistory: boolean,
  control: ScanControl,
  progress?: ScanProgressTracker,
  previousAddress?: ScannedAddress,
  forceHistory = false,
): Promise<ScannedAddress> => {
  const { check, runNetworkTask } = control;
  check();
  // The transport coalesces watches from a whole branch batch. The separate
  // history/UTXO limiter must not fragment them into smaller requests.
  const status = electrum.subscribeAddressStatus
    ? await watchAddressStatus(electrum, derived.address)
    : undefined;
  check();
  const skipHistory = status === null && !forceHistory && !(previousAddress && hasKnownActivity(previousAddress));
  const addressHistory = skipHistory ? [] : await readElectrumWithRetry({
    address: derived.address,
    operation: 'history',
    check,
    read: async () => {
      const history = await runNetworkTask(() => electrum.getAddressHistory(derived.address));
      check();
      // A replacement or reorg may have cleared the watch in the meantime.
      // Never publish an empty history while the server still reports activity.
      if (
        history.length === 0 && status !== undefined
        && await watchAddressStatus(electrum, derived.address) !== null
      ) {
        throw new ElectrumInvalidResponseError('blockchain.scripthash.get_history', 'active address has no history');
      }
      return history;
    },
  });
  check();
  const used = addressHistory.length > 0;

  if (!used) {
    progress?.complete();
    return {
      ...derived,
      balance: { confirmedSats: 0, unconfirmedSats: 0, totalSats: 0 },
      utxos: [],
      history: [],
      used: false,
    };
  }

  const baseUtxos = await readElectrumWithRetry({
    address: derived.address,
    operation: 'utxos',
    check,
    read: () => runNetworkTask(() => electrum.getAddressUtxos(derived.address)),
  });
  check();
  const hydratedUtxos = derived.scriptType === 'p2pkh'
    ? await hydrateLegacyUtxos(baseUtxos, electrum, runNetworkTask)
    : baseUtxos;
  const utxos = await annotateCoinbaseMaturity(
    hydratedUtxos,
    previousAddress?.utxos ?? [],
    async (txid) => {
      const cached = hydratedUtxos.find((utxo) => utxo.txid === txid)?.rawTx;
      if (cached) return cached;
      if (!electrum.getTransactionHex) throw new Error('Transaction lookup unavailable.');
      return runNetworkTask(() => electrum.getTransactionHex!(txid));
    },
  );
  check();
  const confirmedSats = utxos
    .filter((utxo) => utxo.confirmations > 0)
    .reduce((total, utxo) => total + utxo.valueSats, 0);
  const unconfirmedSats = utxos
    .filter((utxo) => utxo.confirmations <= 0)
    .reduce((total, utxo) => total + utxo.valueSats, 0);
  const balance: ElectrumBalance = {
    confirmedSats,
    unconfirmedSats,
    totalSats: confirmedSats + unconfirmedSats,
  };
  const spendableUtxoTxids = new Set(
    utxos.filter(isTransparentUtxoSpendable).map((utxo) => utxo.txid),
  );
  const history = includeHistory
    ? addressHistory
    : addressHistory.filter((entry) => spendableUtxoTxids.has(entry.txid));
  progress?.complete();
  return { ...derived, balance, utxos, history, used };
};

const scanDerivedAddress = (
  derived: DerivedAddress,
  electrum: ElectrumReader,
  includeHistory: boolean,
  control: ScanControl,
  progress?: ScanProgressTracker,
  previousAddress?: ScannedAddress,
  forceHistory = false,
): Promise<ScannedAddress> => {
  return scanDerivedAddressUnchecked(
    derived,
    electrum,
    includeHistory,
    control,
    progress,
    previousAddress,
    forceHistory,
  ).catch((caught) => {
    control.fail(caught);
    throw caught;
  });
};

const scanBranch = async (
  mnemonic: string,
  template: AccountTemplate,
  branch: HdBranch,
  electrum: ElectrumReader,
  gapLimit: number,
  includeHistory: boolean,
  crypto: NitoWalletCryptoApi,
  control: ScanControl,
  progress?: ScanProgressTracker,
  previousSnapshot?: TransparentWalletSnapshot,
  highestIssuedIndex = -1,
  onlyAddresses?: ReadonlySet<string>,
) => {
  control.check();
  const previousBranch = previousSnapshot?.addresses
    .filter((address) => address.accountKey === template.key && address.branch === branch)
    .sort((a, b) => a.index - b.index) ?? [];
  const byIndex = new Map<number, ScannedAddress>();
  for (const address of previousBranch) {
    if (
      byIndex.has(address.index) || address.path !== deriveHdPath(template.key, branch, address.index)
      || address.scriptType !== template.scriptType
    ) {
      throw new Error('Invalid previous HD address coverage.');
    }
    byIndex.set(address.index, address);
  }

  // A full scan establishes watches for all known addresses, including sparse
  // recoveries. Notification scans reuse the current session's unaffected rows.
  const targets = onlyAddresses
    ? previousBranch.filter((address) => onlyAddresses.has(address.address))
    : previousBranch;
  if (targets.length > 0) {
    progress?.reserve(targets.length);
    const refreshed = await mapWithConcurrency(targets, SCAN_BATCH_SIZE, (address) =>
      scanDerivedAddress(address, electrum, includeHistory, control, progress, address, !!onlyAddresses),
    );
    for (const address of refreshed) byIndex.set(address.index, address);
  }

  // Keep the gap after a recovered payment even if a reorg just removed it.
  // Sparse rows are not proof that the indices before them were checked.
  let requiredThrough = highestIssuedIndex;
  for (const previous of previousBranch) {
    if (hasKnownActivity(previous) || byIndex.get(previous.index)!.used) {
      requiredThrough = Math.max(requiredThrough, previous.index + gapLimit);
    }
  }
  let index = 0;
  let consecutiveEmpty = 0;
  while (true) {
    control.check();
    while (byIndex.has(index)) {
      consecutiveEmpty = byIndex.get(index)!.used ? 0 : consecutiveEmpty + 1;
      index += 1;
    }
    if (consecutiveEmpty >= gapLimit && index > requiredThrough) break;

    const batchSize = Math.min(
      SCAN_BATCH_SIZE,
      Math.max(gapLimit - consecutiveEmpty, requiredThrough - index + 1),
    );
    const indices = Array.from({ length: batchSize }, (_, offset) => index + offset);
    const derivedBatch = await deriveAddressBatch(mnemonic, template, branch, indices, crypto);
    control.check();
    const missing = derivedBatch.filter((derived) => {
      const known = byIndex.get(derived.index);
      if (known && known.address !== derived.address) {
        throw new Error('Recovered address does not match the derived path.');
      }
      return !known;
    });
    progress?.reserve(missing.length);
    const scanned = await settleAll(missing.map((derived) =>
      scanDerivedAddress(derived, electrum, includeHistory, control, progress),
    ));
    for (const address of scanned) byIndex.set(address.index, address);
  }

  return [...byIndex.values()].sort((a, b) => a.index - b.index);
};

export const scanTransparentWallet = async ({
  mnemonic,
  electrum,
  gapLimit = DEFAULT_GAP_LIMIT,
  includeHistory = false,
  previousSnapshot,
  crypto,
  onProgress,
  maxConcurrentNetworkRequests = SCAN_NETWORK_CONCURRENCY,
  issuedAddresses = [],
  onlyAddresses,
  isCurrent,
}: {
  mnemonic: string;
  electrum: ElectrumReader;
  gapLimit?: number;
  includeHistory?: boolean;
  previousSnapshot?: TransparentWalletSnapshot | null;
  crypto: NitoWalletCryptoApi;
  onProgress?: TransparentScanProgress;
  maxConcurrentNetworkRequests?: number;
  issuedAddresses?: readonly HdScanRequirement[];
  /** Healthy notification refresh only; cold starts and reconnects must scan every row. */
  onlyAddresses?: readonly string[];
  isCurrent?: () => boolean;
}): Promise<TransparentWalletSnapshot> => {
  if (!Number.isSafeInteger(gapLimit) || gapLimit < 1) {
    throw new Error('Invalid HD gap limit.');
  }
  const requestedAddresses = previousSnapshot && onlyAddresses ? new Set(onlyAddresses) : undefined;
  const issuedBySequence = new Map<string, number>();
  for (const requirement of issuedAddresses) {
    if (
      !Number.isSafeInteger(requirement.highestIssuedIndex)
      || requirement.highestIssuedIndex < 0
    ) {
      throw new Error('Invalid issued HD address requirement.');
    }
    const key = `${requirement.accountKey}:${requirement.branch}`;
    if (issuedBySequence.has(key)) {
      throw new Error(`Duplicate issued HD address requirement for ${key}.`);
    }
    issuedBySequence.set(key, requirement.highestIssuedIndex);
  }
  const control = createScanControl(electrum, maxConcurrentNetworkRequests, isCurrent);
  const progress = createScanProgressTracker(onProgress);
  const scannedAccounts = await settleAll(
    ACCOUNT_TEMPLATES.flatMap((template) => [
      scanBranch(
        mnemonic,
        template,
        'external',
        electrum,
        gapLimit,
        includeHistory,
        crypto,
        control,
        progress,
        previousSnapshot ?? undefined,
        issuedBySequence.get(`${template.key}:external`) ?? -1,
        requestedAddresses,
      ),
      scanBranch(
        mnemonic,
        template,
        'internal',
        electrum,
        gapLimit,
        includeHistory,
        crypto,
        control,
        progress,
        previousSnapshot ?? undefined,
        issuedBySequence.get(`${template.key}:internal`) ?? -1,
        requestedAddresses,
      ),
    ]),
  );
  control.check();
  const addresses = scannedAccounts.flat();
  progress?.finish();
  return buildSnapshot(addresses, gapLimit);
};

export const refreshKnownUsedAddresses = async ({
  snapshot,
  electrum,
  includeHistory = false,
  onlyAddresses,
  onProgress,
  isCurrent,
}: {
  snapshot: TransparentWalletSnapshot;
  electrum: ElectrumReader;
  includeHistory?: boolean;
  onlyAddresses?: readonly string[];
  onProgress?: TransparentScanProgress;
  isCurrent?: () => boolean;
}): Promise<TransparentWalletSnapshot> => {
  const requestedAddresses = onlyAddresses ? new Set(onlyAddresses) : null;
  const targets = snapshot.addresses.filter((address) =>
    requestedAddresses
      ? requestedAddresses.has(address.address)
      : address.used || address.utxos.length > 0 || address.balance.unconfirmedSats !== 0,
  );
  const control = createScanControl(electrum, SCAN_NETWORK_CONCURRENCY, isCurrent);
  const progress = createScanProgressTracker(onProgress);
  progress?.reserve(targets.length);
  const refreshed = await mapWithConcurrency(
    targets,
    SCAN_COLLECTION_CONCURRENCY,
    (address) => scanDerivedAddress(
      address,
      electrum,
      includeHistory,
      control,
      progress,
      address,
      true,
    ),
  );
  control.check();
  const refreshedByPath = new Map(refreshed.map((address) => [address.path, address]));
  const addresses = snapshot.addresses.map((address) => refreshedByPath.get(address.path) ?? address);

  progress?.finish();
  return buildSnapshot(addresses, snapshot.gapLimit);
};

export const scanP2wpkhAccount = scanTransparentWallet;

export const satoshisToNito = (
  sats: number | bigint,
  language: LanguageCode,
) => formatNitoAmount(sats, language);
