import { checkOperationFee, sameFeeQuote, type FeeQuote } from './feePolicy';
import {
  assertTransparentSendFitsAvailable, calculateMaxTransparentSendAmount, prepareUnsignedTransparentMultiSend,
  prepareUnsignedTransparentConsolidation, type TransparentSendOutput,
} from './transparentSend';

type Payment = Parameters<typeof prepareUnsignedTransparentMultiSend>[0];
export type ReviewedSend = Awaited<ReturnType<typeof prepareUnsignedTransparentMultiSendReview>>;
export type ReviewedConsolidation = Awaited<ReturnType<typeof prepareUnsignedTransparentConsolidationReview>>;

type MaxRequest = Payment & { targetIndex: number };

/** A draft-only cache. Snapshot identity, rate, change script and every fixed output must match. */
export class DraftMaximum {
  private entries = new WeakMap<Payment['snapshot'], { key: string; pending: ReturnType<typeof calculateMaxTransparentSendAmount> }>();
  clear() { this.entries = new WeakMap(); }
  quote(args: MaxRequest) {
    const { snapshot, outputs, targetIndex, feePerVbyte, changeAddress } = args;
    const key = JSON.stringify([feePerVbyte.toString(), changeAddress, targetIndex,
      outputs.map((out, i) => [out.address.trim(), i === targetIndex ? null : out.amountSats.toString()])]);
    const old = this.entries.get(snapshot);
    if (old?.key === key) return old.pending;
    const entry = { key, pending: calculateMaxTransparentSendAmount(args) };
    this.entries.set(snapshot, entry);
    void entry.pending.catch(() => { if (this.entries.get(snapshot) === entry) this.entries.delete(snapshot); });
    return entry.pending;
  }
}

/** Keep all explicitly entered amounts unchanged. Only the chosen Maximum may move. */
export async function outputsForFee(args: Payment, maxIndex: number | null, draft?: DraftMaximum): Promise<TransparentSendOutput[]> {
  if (maxIndex === null) return args.outputs;
  const request = { ...args, targetIndex: maxIndex };
  const max = await (draft ? draft.quote(request) : calculateMaxTransparentSendAmount(request));
  checkOperationFee(max.feeSats);
  return args.outputs.map((output, i) => i === maxIndex ? { ...output, amountSats: max.amountSats } : output);
}

export async function prepareUnsignedTransparentMultiSendReview(args: Omit<Payment, 'feePerVbyte'>, quote: FeeQuote, maxIndex: number | null, draft?: DraftMaximum) {
  const priced = { ...args, feePerVbyte: quote.rate };
  const outputs = await outputsForFee(priced, maxIndex, draft);
  const transaction = await prepareUnsignedTransparentMultiSend({ ...priced, outputs });
  checkOperationFee(transaction.feeSats);
  assertTransparentSendFitsAvailable(outputs.reduce((sum, o) => sum + o.amountSats, BigInt(transaction.feeSats)) <= BigInt(args.snapshot.spendableSats));
  return { ...transaction, feeQuote: quote, maxIndex };
}

export async function prepareUnsignedTransparentConsolidationReview(
  args: Omit<Parameters<typeof prepareUnsignedTransparentConsolidation>[0], 'feePerVbyte'>, quote: FeeQuote,
) {
  const plan = await prepareUnsignedTransparentConsolidation({ ...args, feePerVbyte: quote.rate });
  checkOperationFee(plan.totalFeeSats);
  return { ...plan, feeQuote: quote };
}

/** A replacement preview is never approval to sign. The caller must wait for another tap. */
export async function feeReviewChanged(reviewed: FeeQuote, resolve: () => Promise<FeeQuote>, replace: (quote: FeeQuote) => Promise<void>): Promise<boolean> {
  const current = await resolve();
  if (sameFeeQuote(reviewed, current)) return false;
  await replace(current);
  return true;
}
