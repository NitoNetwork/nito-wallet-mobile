import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { Keyboard } from 'react-native';
import { expect, it, vi } from 'vitest';

import { makeTranslator } from '../i18n';
import { SendTab } from './tabs';

vi.mock('react-native', async (original) => ({
  ...await original<typeof import('react-native')>(),
  Keyboard: { dismiss: vi.fn() }, Text: 'Text', TextInput: 'TextInput', TouchableOpacity: 'TouchableOpacity', View: 'View',
}));
vi.mock('react-native-qrcode-svg', () => ({ default: 'QRCode' }));
vi.mock('../services/walletHistoryDb', () => ({ loadTransactionOutputCache: vi.fn() }));
vi.mock('./components', () => ({ ActionButton: 'ActionButton' }));
vi.mock('./themeContext', () => ({ useStyles: () => ({}), useThemeColor: () => (color: string) => color }));

type Props = { children?: ReactNode; disabled?: boolean; onPress?: () => void };
function buttons(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<Props>(node)) return [];
  return node.props.onPress ? [node] : buttons(node.props.children);
}

it('dismisses the keyboard on the first Maximum tap, before filling the requested row', () => {
  const t = makeTranslator('en');
  const fill = vi.fn();
  const unused = vi.fn();
  const screen = SendTab({
    t, language: 'en', actionLocked: false, pendingAction: null, broadcasting: false,
    network: { status: 'connected', error: '', serverUrl: '', height: 10, fullHistoryEnabled: false,
      snapshot: { confirmedSats: 0, unconfirmedSats: 0, balanceSats: 0, spendableSats: 0,
        utxos: [], history: [], addresses: [], usedAddresses: [], spendableAddresses: [], gapLimit: 20, scannedAt: '' } },
    feeControls: { choice: { mode: 'auto' }, state: { kind: 'ready', quote: { mode: 'auto', rate: 3n } }, select: unused, refresh: unused },
    recipients: [{ id: 8, address: 'first', amount: '1' }, { id: 9, address: 'second', amount: '' }],
    recipientErrors: {}, sendEstimate: null, sendEstimatePending: false, preparedTx: null,
    preparedConsolidation: null, financialReviewChanged: false, onChangeRecipient: unused,
    onAddRecipient: unused, onRemoveRecipient: unused, onOpenQrScanner: unused, onFillMax: fill,
    onPrepareSend: unused, onBroadcastTx: unused, onBroadcastConsolidation: unused, onPreparedReviewLayout: unused,
  });
  const max = buttons(screen).filter(({ props }) =>
    isValidElement<Props>(props.children) && props.children.props.children === t('actions.max'));
  expect(max.map(({ props }) => props.disabled)).toEqual([true, false]);
  expect(Keyboard.dismiss).not.toHaveBeenCalled();
  max[1]!.props.onPress!();
  expect(Keyboard.dismiss).toHaveBeenCalledExactlyOnceWith();
  expect(fill).toHaveBeenCalledExactlyOnceWith(9);
  expect(Keyboard.dismiss).toHaveBeenCalledBefore(fill);
  expect(unused).not.toHaveBeenCalled();
});
