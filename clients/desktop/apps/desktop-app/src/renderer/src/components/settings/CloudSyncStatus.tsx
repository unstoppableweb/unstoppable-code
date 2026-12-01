import type { JSX } from 'react';
import type { TelemetrySyncStatus } from '@canopy/desktop-shared/types';
import { StatusGlyph } from '@canopy/ui-shared/components';
import { LoadingSpinner } from '@/components/shared/loading';
import { formatRelativeTime } from '@/lib/format';

export interface CloudSyncStatusProps {
  status: TelemetrySyncStatus | null;
  /**
   * Whether a usable cloud credential currently resolves to an account, from
   * `useCanopyCloudCredentialUsable()`. `null` while that load is still in
   * flight, so an in-flight read never flashes a disconnected label at a
   * linked user.
   */
  cloudConnected: boolean | null;
}

/** A sync that is not getting through, for the Share activity row to say. */
export interface CloudSyncProblem {
  /** Our sentence for it, in place of the row's subtitle. */
  readonly message: string;
  /** What the person can do about it; `null` when nothing is left to do. */
  readonly fix: 'sign-in' | 'try-again' | null;
}

function waitingItems(pendingCount: number): string {
  if (pendingCount <= 0) return '';
  return pendingCount === 1 ? ' 1 item' : ` ${pendingCount} items`;
}

/**
 * The sync problem the Share activity row reports in its subtitle, or `null`
 * when sync is working, waiting or off (`CloudSyncStatus` says those under
 * the row).
 *
 * A missing credential ranks above a failed upload: it is the cause of any
 * failure recorded under it, and signing in is the fix. `TelemetrySyncStatus`
 * is network truth only, so a disconnected account would otherwise read as
 * "Synced 14h ago · 237 pending" while nothing can upload; merging in account
 * connectivity is this module's job (see the {@link TelemetrySyncStatus} doc
 * comment). A failed upload is retried by main on a schedule; Try again
 * uploads now instead of waiting for it.
 *
 * Try again is offered only while main still holds the failed upload, which
 * is what `lastError` says. `pendingCount` cannot stand in for that: it leaves
 * out an envelope-only batch that is still queued, and counts items that
 * never failed.
 */
export function cloudSyncProblem(
  status: TelemetrySyncStatus | null,
  cloudConnected: boolean | null,
): CloudSyncProblem | null {
  if (status === null || !status.sharingActive || status.isSyncing) {
    return null;
  }
  const items = waitingItems(status.pendingCount);
  if (cloudConnected === false) {
    return { message: `Sign in to sync${items}.`, fix: 'sign-in' };
  }
  if (status.lastError === 'upload-failed') {
    return { message: `Couldn't sync${items}.`, fix: 'try-again' };
  }
  // `lastErrorAt` without `lastError`: an upload failed and main no longer
  // holds what it carried (it gave up after its retries, the server refused
  // it for good, or the work was removed), so there is nothing to send again
  // and no Try again. No count either: what is waiting now is not what
  // failed. The next upload that succeeds clears it.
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

/**
 * The last-sync status line under Settings → Privacy's Share activity row:
 * syncing, synced, paused, waiting or privacy enabled, in words and with no
 * status dot. A sync that is not getting through is not a line here: the row
 * says it in its subtitle, with its fix beside the control
 * ({@link cloudSyncProblem}), and this renders nothing.
 */
export function CloudSyncStatus({
  status,
  cloudConnected,
}: CloudSyncStatusProps): JSX.Element | null {
  if (status === null || cloudSyncProblem(status, cloudConnected) !== null) {
    return null;
  }

  const { isSyncing, pendingCount, sharingActive, lastSyncedAt } = status;

  let content: JSX.Element;

  // CAN-3512: sync that should run but does not reads `Sync paused`. A stalled
  // queue ranks below the sign-in and upload-failure states, which the row
  // reports itself.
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
