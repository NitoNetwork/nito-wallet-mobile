import {
  AUTO_FEE_TARGET, electrumFeeRate, FEE_QUOTE_TTL_MS, FeePolicyError, manualFeeRate, MAX_FEE_RATE,
  type FeeChoice, type FeeQuote,
} from '../wallet/feePolicy';

type FeeReader = {
  readonly currentServerUrl: string;
  readonly blockHeight: number;
  readonly chainRevision: number;
  request(method: string, params: unknown[]): Promise<unknown>;
};
type CachedRate = { key: string; expires: number; value: Promise<bigint | null> };

export async function estimateNetworkRate(reader: Pick<FeeReader, 'request'>): Promise<bigint> {
  const rate = electrumFeeRate(await reader.request('blockchain.estimatefee', [AUTO_FEE_TARGET]));
  if (rate === null || rate <= 0n) throw new FeePolicyError('unavailable');
  if (rate > MAX_FEE_RATE) throw new FeePolicyError('excessive');
  return rate;
}

/** One active connection; fee RPCs do not include addresses or transaction details. */
export class FeeQuoteBook {
  private cache = new Map<'estimate' | 'relay', CachedRate>();
  constructor(private readonly reader: FeeReader, private readonly alternate?: () => Promise<bigint>,
    private readonly now: () => number = Date.now) {}

  private get key() { return `${this.reader.currentServerUrl}:${this.reader.blockHeight}:${this.reader.chainRevision}`; }

  private cached(kind: 'estimate' | 'relay', query: () => Promise<bigint | null>) {
    const key = this.key;
    const current = this.cache.get(kind);
    if (current?.key === key && current.expires > this.now()) return current.value;
    const value = query().catch((error: unknown) => {
      if (this.cache.get(kind)?.value === value) this.cache.delete(kind);
      throw error;
    });
    this.cache.set(kind, { key, expires: this.now() + FEE_QUOTE_TTL_MS, value });
    return value;
  }

  async quote(choice: FeeChoice): Promise<FeeQuote> {
    const key = this.key;
    const manual = choice.mode === 'manual' ? manualFeeRate(choice.input) : null;
    const floor = this.cached('relay', async () => {
      // Some custom servers lack this RPC. A successful Core smart fee includes
      // its own mempool floor; manual mode doesn't require a working estimator.
      const raw = await this.reader.request('blockchain.relayfee', []).catch(() => null);
      return electrumFeeRate(raw);
    });
    const estimate = manual ?? this.cached('estimate', async () => {
      try { return await estimateNetworkRate(this.reader); } catch (error) {
        if (error instanceof FeePolicyError && error.issue === 'excessive') throw error;
        if (!this.alternate || this.key !== key) throw new FeePolicyError('unavailable');
        try { return await this.alternate(); } catch (alternateError) {
          if (alternateError instanceof FeePolicyError) throw alternateError;
          throw new FeePolicyError('unavailable');
        }
      }
    });
    const [minimum, proposed] = await Promise.all([floor, estimate]);
    if (this.key !== key || proposed === null || proposed <= 0n) throw new FeePolicyError('unavailable');
    if (proposed > MAX_FEE_RATE || (minimum ?? 0n) > MAX_FEE_RATE) throw new FeePolicyError('excessive');
    if (manual !== null && minimum !== null && manual < minimum) throw new FeePolicyError('belowRelay');
    return { mode: choice.mode, rate: minimum !== null && minimum > proposed ? minimum : proposed };
  }
}
