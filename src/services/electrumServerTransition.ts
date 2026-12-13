import type { NitoElectrumClient } from '../network/electrum';
import { reportNonFinancialFailure } from './diagnostics';
import type { WalletNetworkController } from './walletNetworkController';

export const invalidateElectrumRuntimeForServerChange = ({
  client,
  controller,
  walletId,
  clearClient,
  clearPreparedTransaction,
  clearPreparedConsolidation,
  clearDeferredNetworkWork,
}: {
  client: NitoElectrumClient | null;
  controller: WalletNetworkController;
  walletId: string | null;
  clearClient: () => void;
  clearPreparedTransaction: () => void;
  clearPreparedConsolidation: () => void;
  clearDeferredNetworkWork: () => void;
}): void => {
  controller.cancel();
  // Detach the old client's watches while the application still owns its ref.
  clearDeferredNetworkWork();
  try {
    client?.disconnect(new Error('Electrum server changed.'));
  } catch (caught) {
    reportNonFinancialFailure('electrum disconnect during server change', caught);
  }
  clearClient();
  clearPreparedTransaction();
  clearPreparedConsolidation();
  if (walletId) {
    controller.beginWalletSession(walletId);
  }
};
