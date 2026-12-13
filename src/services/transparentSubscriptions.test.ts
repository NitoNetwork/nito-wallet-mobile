import { describe, expect, it, vi } from 'vitest';

import {
  clearTransparentSubscriptions, observeTransparentAddresses, watchAddressStatus,
  type TransparentSubscriptionSource,
} from './transparentSubscriptions';

type Subscribe = TransparentSubscriptionSource['subscribeAddressStatus'];
const digest = 'bc'.repeat(32);

describe('scan and wallet subscription handoff', () => {
  it('coalesces reads and delivers early changes once, when their addresses become visible', async () => {
    const subscribeAddressStatus = vi.fn<Subscribe>(async (address, notify) => {
      notify(digest, address);
      return { status: null, unsubscribe: vi.fn() };
    });
    const client = { subscribeAddressStatus };
    const obsolete = vi.fn();
    const current = vi.fn();
    const watch = () => watchAddressStatus(client, 'a');
    expect(await Promise.all([watch(), watch()])).toEqual([digest, digest]);
    expect(subscribeAddressStatus).toHaveBeenCalledOnce();
    const detach = observeTransparentAddresses(client, ['b'], obsolete);
    await Promise.resolve();
    observeTransparentAddresses(client, ['a', 'b'], current);
    detach();
    await Promise.resolve();
    expect(obsolete).not.toHaveBeenCalled();
    expect(current.mock.calls).toEqual([[['a']]]);
    observeTransparentAddresses(client, ['a'], current);
    await Promise.resolve();
    expect(current).toHaveBeenCalledOnce();
  });

  it('does not await an old generation or allow it to overwrite or detach a new watch', async () => {
    const unsubscribe = vi.fn();
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    const subscribeAddressStatus = vi.fn<Subscribe>()
      .mockImplementationOnce(async () => {
        await stalled;
        return { status: null, unsubscribe };
      })
      .mockResolvedValue({ status: digest, unsubscribe: vi.fn() });
    const client = { subscribeAddressStatus, connectionGeneration: 1 };
    const old = watchAddressStatus(client, 'a');
    client.connectionGeneration++;
    expect(await watchAddressStatus(client, 'a')).toBe(digest);
    release();
    await expect(old).rejects.toThrow('superseded');
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(await watchAddressStatus(client, 'a')).toBe(digest);
    expect(subscribeAddressStatus).toHaveBeenCalledTimes(2);
  });

  it('drops queued events on lock, including late callbacks from the detached client', async () => {
    const unsubscribe = vi.fn();
    const subscribeAddressStatus = vi.fn<Subscribe>().mockResolvedValue({ status: null, unsubscribe });
    const client = { subscribeAddressStatus };
    await watchAddressStatus(client, 'a');
    const observer = vi.fn();
    observeTransparentAddresses(client, ['a'], observer);
    const notify = subscribeAddressStatus.mock.calls[0]![1];
    notify(digest, 'a');
    clearTransparentSubscriptions(client);
    notify(null, 'a');
    await Promise.resolve();
    expect(observer).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
