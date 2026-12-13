import { ElectrumSessionUnhealthyError } from '../network/electrum';

type Status = string | null;
export type TransparentSubscriptionSource = {
  readonly connectionGeneration?: number;
  readonly connected?: boolean;
  subscribeAddressStatus: (
    address: string,
    listener: (status: Status, address: string, restored?: boolean) => void,
  ) => Promise<{ status: Status; unsubscribe: () => void }>;
};

type Source = Partial<TransparentSubscriptionSource>;
type Watch = {
  generation?: number;
  status?: Status;
  renew: boolean;
  ready?: Promise<void>;
  unsubscribe?: () => void;
};
type Pool = {
  watches: Map<string, Watch>;
  dirty: Set<string>;
  scheduled: boolean;
  observer?: { addresses: Set<string>; notify: (addresses: string[]) => void };
};

// Neither live statuses nor subscriptions belong in the persisted wallet cache.
const pools = new WeakMap<Source, Pool>();
const poolFor = (client: Source): Pool => {
  let pool = pools.get(client);
  if (!pool) {
    pool = { watches: new Map(), dirty: new Set(), scheduled: false };
    pools.set(client, pool);
  }
  return pool;
};

const deliver = (pool: Pool) => {
  if (!pool.observer || !pool.dirty.size || pool.scheduled) return;
  pool.scheduled = true;
  queueMicrotask(() => {
    pool.scheduled = false;
    const observer = pool.observer;
    if (!observer) return;
    // Keep notifications for addresses discovered before React receives the snapshot.
    const changes = [...pool.dirty].filter((address) => observer.addresses.has(address));
    for (const address of changes) pool.dirty.delete(address);
    if (changes.length) observer.notify(changes);
  });
};

export const observeTransparentAddresses = (
  client: Source,
  addresses: readonly string[],
  notify: (addresses: string[]) => void,
): (() => void) => {
  const pool = poolFor(client);
  const observer = { addresses: new Set(addresses), notify };
  pool.observer = observer;
  deliver(pool);
  return () => {
    if (pool.observer === observer) pool.observer = undefined;
  };
};

export const clearTransparentSubscriptions = (client: Source) => {
  const pool = pools.get(client);
  if (!pool) return;
  pools.delete(client);
  pool.observer = undefined;
  pool.dirty.clear();
  for (const watch of pool.watches.values()) watch.unsubscribe?.();
  pool.watches.clear();
};

// Explicit user refresh must also detect a missed notification on a live
// socket. Leave listeners attached until the scan replaces each watch.
export const renewTransparentSubscriptions = (client: Source) => {
  const pool = pools.get(client);
  if (!pool) return;
  for (const watch of pool.watches.values()) watch.renew = true;
};

const checkedStatus = (value: Status): Status => {
  if (value !== null && (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value))) {
    throw new Error('Invalid ElectrumX subscription status.');
  }
  return value;
};

export const watchAddressStatus = async (client: Source, address: string): Promise<Status> => {
  if (!client.subscribeAddressStatus) throw new Error('Missing ElectrumX subscription method.');
  const pool = poolFor(client);
  const generation = client.connectionGeneration;
  let watch = pool.watches.get(address);
  if (!watch || watch.generation !== generation || (watch.renew && watch.unsubscribe)) {
    watch?.unsubscribe?.();
    const entry: Watch = { generation, renew: false };
    watch = entry;
    pool.watches.set(address, entry);
    // Register before sending: the server can push a change before the initial reply.
    entry.ready = (async () => {
      try {
        const subscription = await client.subscribeAddressStatus!(address, (status, changed, restored) => {
          if (pool.watches.get(address) !== entry || changed !== address) return;
          const previous = entry.status;
          entry.status = checkedStatus(status);
          entry.generation = client.connectionGeneration;
          // A live null can also indicate a dropped watch. Re-arm it on the next read.
          entry.renew = !restored && status === null;
          if (!restored && (previous !== status || entry.renew)) {
            pool.dirty.add(address);
            deliver(pool);
          }
        });
        entry.unsubscribe = subscription.unsubscribe;
        const initial = checkedStatus(subscription.status);
        if (pool.watches.get(address) !== entry || client.connectionGeneration !== generation) {
          throw new ElectrumSessionUnhealthyError('ElectrumX subscription was superseded.');
        }
        if (entry.status === undefined) entry.status = initial;
      } catch (error) {
        entry.unsubscribe?.();
        if (pool.watches.get(address) === entry) pool.watches.delete(address);
        throw error;
      }
    })();
  }
  await watch.ready;
  if (pool.watches.get(address) !== watch || generation !== client.connectionGeneration
      || client.connected === false || watch.status === undefined) {
    throw new ElectrumSessionUnhealthyError('ElectrumX subscription is no longer active.');
  }
  return watch.status;
};
