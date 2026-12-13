import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';

import type { NitoElectrumClient } from '../network/electrum';
import {
  type WalletNetworkController,
  type WalletSyncOptions,
} from '../services/walletNetworkController';
import type { TransparentWalletSnapshot } from '../wallet/transparentScan';
import type { NetworkState } from '../ui/types';
import { bindWalletSubscriptions } from '../services/walletSubscriptionPolicy';
import { clearTransparentSubscriptions } from '../services/transparentSubscriptions';

export const useWalletSubscriptions = ({
  enabled,
  wallet: { walletId, snapshot, serverUrl },
  electrum: { clientRef, networkRef },
  synchronization: { controller, request: requestSync },
  onHeightAdvance,
  onConnectionError,
}: {
  enabled: boolean;
  wallet: {
    walletId: string | undefined;
    snapshot: TransparentWalletSnapshot | null;
    serverUrl: string;
  };
  electrum: {
    clientRef: MutableRefObject<NitoElectrumClient | null>;
    networkRef: MutableRefObject<NetworkState>;
  };
  synchronization: {
    controller: WalletNetworkController;
    request: (options: WalletSyncOptions) => void;
  };
  onHeightAdvance: (height: number) => void;
  onConnectionError: (error: unknown) => void;
}) => {
  const detachRef = useRef<(() => void) | null>(null);

  const flushPendingSync = useCallback(() => {
    controller.finishSync(requestSync);
  }, [controller, requestSync]);

  const clearSubscriptions = useCallback(() => {
    detachRef.current?.();
    detachRef.current = null;
    if (clientRef.current) clearTransparentSubscriptions(clientRef.current);
    controller.clearPendingSync();
  }, [clientRef, controller]);

  useEffect(() => {
    const client = clientRef.current;
    const session = walletId && controller.sessions.capture(walletId);
    if (!enabled || !client || !session) return;
    const detach = bindWalletSubscriptions({
      client,
      snapshot,
      getNetwork: () => networkRef.current,
      isCurrent: () => clientRef.current === client && controller.isCurrent(session),
      isSynchronizing: () => controller.syncInFlight,
      request: (options) => controller.requestOrQueueSync(options, requestSync),
      onHeightAdvance,
      onConnectionError,
    });
    detachRef.current = detach;
    return () => {
      detach();
      if (detachRef.current === detach) detachRef.current = null;
    };
  }, [
    clientRef, controller, enabled, networkRef, onConnectionError, onHeightAdvance,
    requestSync, serverUrl, snapshot, walletId,
  ]);

  return { clearSubscriptions, flushPendingSync };
};
