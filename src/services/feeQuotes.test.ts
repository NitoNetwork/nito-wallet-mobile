import { describe, expect, it, vi } from 'vitest';
import { checkOperationFee, electrumFeeRate, FEE_QUOTE_TTL_MS, manualFeeRate, sameFeeQuote } from '../wallet/feePolicy';
import { FeeQuoteBook } from './feeQuotes';
import { rbfNetworkFeeRate } from '../wallet/transparentRbf';

const auto = { mode: 'auto' } as const;
const manual = (input: string) => ({ mode: 'manual' as const, input });
function reader(estimate: unknown = 0.00005, relay: unknown = 0.00001) {
  return { currentServerUrl: 'wss://primary.test:1', blockHeight: 40, chainRevision: 0,
    request: vi.fn(async (method: string, _params: unknown[]) => method === 'blockchain.estimatefee' ? estimate : relay) };
}

describe('mobile fee quotes', () => {
  it('converts whole coins/kB without a binary floating-point surcharge or the RBF premium', () => {
    expect(electrumFeeRate(0.00005)).toBe(5n);
    expect(electrumFeeRate(0.00005001)).toBe(6n);
    expect(electrumFeeRate(1e-8)).toBe(1n);
    expect(rbfNetworkFeeRate(0.00005)).toBe(6n);
    for (const bad of [-1, NaN, Infinity, '0.00005', null]) expect(electrumFeeRate(bad)).toBeNull();
  });
  it('uses the six-block target, honours the relay floor and shares an in-flight quote', async () => {
    let now = 0;
    const client = reader(0.00005, 0.00006);
    const book = new FeeQuoteBook(client, undefined, () => now);
    const both = await Promise.all([book.quote(auto), book.quote(auto)]);
    expect(both).toEqual([{ mode: 'auto', rate: 6n }, { mode: 'auto', rate: 6n }]);
    expect(client.request.mock.calls).toEqual([['blockchain.relayfee', []], ['blockchain.estimatefee', [6]]]);
    await book.quote(auto);
    expect(client.request).toHaveBeenCalledTimes(2);
    now += FEE_QUOTE_TTL_MS;
    await book.quote(auto);
    client.blockHeight++;
    await book.quote(auto);
    client.currentServerUrl = 'wss://other.test:1';
    await book.quote(auto);
    client.chainRevision++; // A same-height reorg or reconnect also invalidates the quote.
    await book.quote(auto);
    expect(client.request).toHaveBeenCalledTimes(10);
  });
  it('never applies a late result to a different tip', async () => {
    const client = reader();
    const book = new FeeQuoteBook(client);
    const stale = book.quote(auto);
    client.blockHeight++;
    await expect(stale).rejects.toMatchObject({ issue: 'unavailable' });
  });
  it('tries only a supplied alternate and never substitutes the old constant for missing data', async () => {
    const alternate = vi.fn(async () => 3n);
    expect((await new FeeQuoteBook(reader(-1), alternate).quote(auto)).rate).toBe(3n);
    expect(alternate).toHaveBeenCalledOnce();
    await expect(new FeeQuoteBook(reader(-1)).quote(auto)).rejects.toMatchObject({ issue: 'unavailable' });
    await expect(new FeeQuoteBook(reader(1), alternate).quote(auto)).rejects.toMatchObject({ issue: 'excessive' });
    expect(alternate).toHaveBeenCalledOnce();
  });
  it('manual needs no estimate, works during an estimator outage and never raises the typed rate', async () => {
    const client = reader(-1, 0.00003);
    const never = vi.fn();
    const book = new FeeQuoteBook(client, never);
    await expect(book.quote(manual('2'))).rejects.toMatchObject({ issue: 'belowRelay' });
    await expect(book.quote(manual('3'))).resolves.toEqual({ mode: 'manual', rate: 3n });
    expect(client.request.mock.calls).toEqual([['blockchain.relayfee', []]]);
    expect(never).not.toHaveBeenCalled();
    const unsupported = reader(); unsupported.request.mockRejectedValue(new Error('unsupported'));
    expect((await new FeeQuoteBook(unsupported).quote(manual('1'))).rate).toBe(1n);
  });
  it('rejects invalid manual input and unaffordable fee policy, including batch totals', () => {
    for (const input of ['', '0', '-1', '+2', '1e2', '1.5', '2,5', '10001',' 2']) expect(() => manualFeeRate(input)).toThrow();
    expect(manualFeeRate('10000')).toBe(10000n);
    expect(() => checkOperationFee(10_000_000)).not.toThrow();
    for (const fee of [0, -1, 1.5, 10_000_001, Number.POSITIVE_INFINITY]) expect(() => checkOperationFee(fee)).toThrow();
    expect(sameFeeQuote({ mode: 'manual', rate: 5n }, { mode: 'auto', rate: 5n })).toBe(false);
  });
});
