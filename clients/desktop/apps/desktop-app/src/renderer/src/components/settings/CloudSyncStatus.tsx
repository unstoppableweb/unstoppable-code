import type { JSX } from 'react';
import type { TelemetrySyncStatus } from '@canopy/desktop-shared/types';
import { StatusGlyph } from '@canopy/ui-shared/components';
import { LoadingSpinner } from '@/components/shared/loading';
import { formatRelativeTime } from '@/lib/format';

export interface CloudSyncStatusProps {
  status: TelemetrySyncStatus | null;
  cloudConnected: boolean | null;
}

export interface CloudSyncProblem {
  readonly message: string;
  readonly fix: 'sign-in' | 'try-again' | null;
}

function waitingItems(pendingCount: number): string {
  if (pendingCount <= 0) return '';
  return pendingCount === 1 ? ' 1 item' : ` ${pendingCount} items`;
}

export function cloudSyncProblem(
  status: TelemetrySyncStatus | null,
  cloudConnected: boolean | null,
): CloudSyncProblem | null {
  if (status === null || !status.sharingActive || status.isSyncing) {
    return null;
  }
  const items = waitingItems(status.pendingCount);
  if (cloudConnected === false) {
    return { message: `Log in to sync${items}.`, fix: 'sign-in' };
  }
  if (status.lastError === 'upload-failed') {
    return { message: `Couldn't sync${items}.`, fix: 'try-again' };
  }
  if (status.lastErrorAt !== null) {
    return {
      message: "Couldn't sync some activity. It won't be retried.",
      fix: null,
    };
  }
  return null;
}

function pendingSuffix(pendingCount: number): string {
  return pendingCount > 0 ? ` · ${pendingCount} pending` : '';
}

export function CloudSyncStatus({
  status,
  cloudConnected,
}: CloudSyncStatusProps): JSX.Element | null {
  if (status === null || cloudSyncProblem(status, cloudConnected) !== null) {
    return null;
  }

  const { isSyncing, pendingCount, sharingActive, lastSyncedAt } = status;

  let content: JSX.Element;

  const paused = (
    <span
      data-testid="settings-cloud-sync-status-paused"
      className="inline-flex items-center gap-1.5 fg-secondary"
    >
      <StatusGlyph state="paused" size={12} />
      <span>Sync paused{pendingSuffix(pendingCount)}</span>
    </span>
  );

  if (!sharingActive) {
    content = <span className="fg-secondary">Privacy enabled</span>;
  } else if (isSyncing) {
    content = (
      <span className="inline-flex items-center gap-1.5 fg-secondary">
        <LoadingSpinner />
        <span>Syncing…{pendingSuffix(pendingCount)}</span>
      </span>
    );
  } else if (status.pausedReason === 'queue-stalled') {
    content = paused;
  } else if (lastSyncedAt) {
    content = (
      <span className="fg-secondary">
        Synced {formatRelativeTime(lastSyncedAt)}
        {pendingSuffix(pendingCount)}
      </span>
    );
  } else {
    content = (
      <span className="fg-secondary">
        {pendingCount > 0 ? `${pendingCount} pending` : 'Waiting to sync…'}
      </span>
    );
  }

  return (
    <div data-testid="settings-cloud-sync-status" className="text-caption">
      {content}
    </div>
  );
}
