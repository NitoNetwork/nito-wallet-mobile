import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { NitoElectrumClient } from '../network/electrum';
import { FEE_QUOTE_TTL_MS, FeePolicyError, sameFeeQuote, type FeeChoice, type FeeIssue, type FeeQuote } from '../wallet/feePolicy';
import { createFeeQuoteBook } from './electrumClientFactory';
import type { FeeQuoteBook } from './feeQuotes';

export type FeeState = { kind: 'ready'; quote: FeeQuote } | { kind: 'loading' } | { kind: 'error'; issue: FeeIssue };
type Context = { client: NitoElectrumClient; isCurrent: () => boolean };
const automatic: FeeChoice = { mode: 'auto' };

export function useWalletFees(context: () => Context | null, warm: boolean, height: number, server: string) {
  const [choice, setChoice] = useState<FeeChoice>(automatic);
  const selected = useRef(choice);
  const binding = useRef<{ client: NitoElectrumClient; current: () => boolean; book: FeeQuoteBook } | null>(null);
  const [state, setState] = useState<FeeState>({ kind: 'loading' });
  const sequence = useRef(0);

  const select = useCallback((next: FeeChoice) => {
    selected.current = next;
    sequence.current++;
    setState({ kind: 'loading' });
    setChoice(next);
  }, []);
  const reset = useCallback(() => { binding.current = null; select(automatic); }, [select]);

  const resolve = useCallback(async () => {
    const target = context();
    if (!target || !target.isCurrent()) throw new FeePolicyError('unavailable');
    const chosen = selected.current;
    if (!binding.current || binding.current.client !== target.client || !binding.current.current()) {
      binding.current = { client: target.client, current: target.isCurrent, book: createFeeQuoteBook(target.client, target.isCurrent) };
    }
    const result = await binding.current.book.quote(chosen);
    if (!target.isCurrent() || chosen !== selected.current) throw new FeePolicyError('unavailable');
    return result;
  }, [context]);

  const invalidate = useCallback(() => { sequence.current++; }, []);
  const refresh = useCallback(async () => {
    const id = ++sequence.current;
    try {
      const quote = await resolve();
      if (sequence.current === id) setState((last) => last.kind === 'ready' && sameFeeQuote(last.quote, quote) ? last : { kind: 'ready', quote });
    } catch (error) {
      if (sequence.current === id) setState({ kind: 'error', issue: error instanceof FeePolicyError ? error.issue : 'unavailable' });
    }
  }, [resolve]);

  useEffect(() => {
    if (!warm) return;
    const active = () => { if (AppState.currentState !== 'background' && AppState.currentState !== 'inactive') void refresh(); };
    active();
    const timer = setInterval(active, FEE_QUOTE_TTL_MS);
    const subscription = AppState.addEventListener('change', (next) => { if (next === 'active') active(); });
    return () => { invalidate(); clearInterval(timer); subscription.remove(); };
  }, [choice, height, invalidate, refresh, server, warm]);

  return { choice, state, select, reset, resolve, refresh };
}
