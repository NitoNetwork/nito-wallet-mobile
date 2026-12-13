import { describe, expect, it } from 'vitest';

import { syncRequestForBlockStatus } from './walletSubscriptionPolicy';

describe('wallet subscription synchronization policy', () => {
  it('advances an idle wallet without fetching any addresses', () => {
    expect(syncRequestForBlockStatus({
      announcedHeight: 101, currentHeight: 100, hasPendingWork: false,
    })).toBeNull();
  });

  it('targets pending confirmations and reconciles every reorg signal', () => {
    expect(syncRequestForBlockStatus({
      announcedHeight: 101, currentHeight: 100, hasPendingWork: true,
    })).toEqual({ force: true, silent: true, pendingOnly: true });
    for (const announcedHeight of [99, 100]) {
      expect(syncRequestForBlockStatus({
        announcedHeight, currentHeight: 100, hasPendingWork: false,
      })).toEqual({ force: true, silent: true, rescanGap: true });
    }
  });
});
