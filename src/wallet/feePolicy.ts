/** Ordinary payments and consolidations; replacements have additional fee rules. */
export const AUTO_FEE_TARGET = 6;
export const MAX_FEE_RATE = 10_000n; // nitoshis/vB
export const MAX_OPERATION_FEE = 10_000_000n; // 0.1 NITO, including all transactions in a batch
export const FEE_QUOTE_TTL_MS = 60_000;

export type FeeChoice = { mode: 'auto' } | { mode: 'manual'; input: string };
export type FeeQuote = { rate: bigint; mode: FeeChoice['mode'] };
export type FeeIssue = 'unavailable' | 'invalidManual' | 'belowRelay' | 'excessive';
export class FeePolicyError extends Error {
  constructor(readonly issue: FeeIssue) { super(issue); }
}

/** NITO per 1,000 virtual bytes to whole nitoshis/vB: round upward exactly once. */
export function electrumFeeRate(value: unknown): bigint | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const [mantissa, exponent = '0'] = value.toString().toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa!.split('.');
  const digits = BigInt(`${whole}${fraction}`);
  const power = 5 + Number(exponent) - fraction.length;
  if (power >= 0) return digits * 10n ** BigInt(power);
  const divisor = 10n ** BigInt(-power);
  return (digits + divisor - 1n) / divisor;
}

export function manualFeeRate(input: string): bigint {
  if (!/^[1-9][0-9]{0,4}$/.test(input)) throw new FeePolicyError('invalidManual');
  const value = BigInt(input);
  if (value > MAX_FEE_RATE) throw new FeePolicyError('invalidManual');
  return value;
}

export function checkOperationFee(sats: number): void {
  if (!Number.isSafeInteger(sats) || sats <= 0 || BigInt(sats) > MAX_OPERATION_FEE) {
    throw new FeePolicyError('excessive');
  }
}

export function sameFeeQuote(a: FeeQuote, b: FeeQuote): boolean {
  return a.rate === b.rate && a.mode === b.mode;
}
