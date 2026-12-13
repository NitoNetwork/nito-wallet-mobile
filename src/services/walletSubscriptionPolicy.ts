import type { NitoElectrumClient } from '../network/electrum';
import type { NetworkState } from '../ui/types';
import { hasPendingWork } from '../wallet/pendingRefresh';
import { observeTransparentAddresses } from './transparentSubscriptions';
import type { WalletSyncOptions } from './walletNetworkController';

const fullRefresh = (): WalletSyncOptions => ({ force: true, silent: true, rescanGap: true });

export const syncRequestForBlockStatus = ({
  announcedHeight,
  currentHeight,
  hasPendingWork,
}: {
  announcedHeight: number;
  currentHeight: number;
  hasPendingWork: boolean;
}): WalletSyncOptions | null => {
  if (announcedHeight <= currentHeight) return fullRefresh();
  return hasPendingWork ? { force: true, silent: true, pendingOnly: true } : null;
};

// The scanner owns the watches. Rebinding after a render only changes their
// consumer; it never sends another subscription request.
export const bindWalletSubscriptions = ({
  client, snapshot, getNetwork, isCurrent, isSynchronizing, request, onHeightAdvance, onConnectionError,
}: {
  client: NitoElectrumClient;
  snapshot: NetworkState['snapshot'];
  getNetwork: () => NetworkState;
  isCurrent: () => boolean;
  isSynchronizing: () => boolean;
  request: (options: WalletSyncOptions) => void;
  onHeightAdvance: (height: number) => void;
  onConnectionError: (error: unknown) => void;
}) => {
  let active = true;
  const observe = observeTransparentAddresses(client, snapshot?.addresses.map((row) => row.address) ?? [], (onlyAddresses) => {
    if (active && isCurrent()) request({ force: true, silent: true, onlyAddresses });
  });
  const connection = client.subscribeConnectionState((state) => {
    if (!active || !isCurrent()) return;
    if (!state.connected) {
      onConnectionError(state.error ?? new Error('ElectrumX connection closed.'));
    } else if (state.reconnected && !isSynchronizing()) {
      // An active synchronization already restarts discovery on the new
      // socket. Queuing another retry here could defeat reconnect backoff.
      request(fullRefresh());
    }
  });
  const onBlock = (announcedHeight: number) => {
    if (!active || !isCurrent()) return;
    const current = getNetwork();
    if (!current.snapshot || current.status === 'error') {
      request(fullRefresh());
      return;
    }
    const options = syncRequestForBlockStatus({
      announcedHeight,
      currentHeight: current.height,
      hasPendingWork: hasPendingWork(current.snapshot),
    });
    if (options) request(options);
    else onHeightAdvance(announcedHeight);
  };
  const blocks = client.subscribeBlockHeight(onBlock);
  if (client.connected && snapshot && client.blockHeight !== getNetwork().height) {
    onBlock(client.blockHeight);
  }
  return () => {
    active = false;
    observe();
    connection();
    blocks();
  };
};
