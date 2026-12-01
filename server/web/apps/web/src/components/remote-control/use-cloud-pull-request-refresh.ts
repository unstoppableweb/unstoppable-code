'use client';

import { useEffect, useRef } from 'react';
import {
  CLOUD_PULL_REQUEST_REFRESH_INTERVAL_MS,
  pullRequestRefreshIntervalMs,
  startPullRequestRefresh,
} from '@/lib/remote-control/pull-request-refresh-schedule';
import type { RemoteControlPrStatusEntity } from './remote-control-types';

export { CLOUD_PULL_REQUEST_REFRESH_INTERVAL_MS };

export interface CloudPullRequestRefreshOptions {
  /** The target is a cloud repository worktree with the PR reader enabled. */
  readonly enabled: boolean;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly refresh: (args: {
    workspaceLocalId: string;
    worktreeLocalId: string;
  }) => Promise<void>;
  /** The worktree's current status, which sets the cadence (REG-3026). */
  readonly prStatus?: RemoteControlPrStatusEntity;
}

/**
 * Refreshes the selected worktree's pull request while the Activity rail is
 * open: once on open (and on every selection change), then on desktop's
 * cadence while the page is visible, and once more when the page becomes visible
 * again. A failure (a rate limit, a sleeping sandbox) waits for the next
 * tick; the browser-side state already pauses rate-limited worktrees.
 */
export function useCloudPullRequestRefresh(
  options: CloudPullRequestRefreshOptions,
): void {
  const refreshRef = useRef(options.refresh);
  useEffect(() => {
    refreshRef.current = options.refresh;
  }, [options.refresh]);
  const statusRef = useRef(options.prStatus);
  useEffect(() => {
    statusRef.current = options.prStatus;
  }, [options.prStatus]);

  const { enabled, workspaceLocalId, worktreeLocalId } = options;
  useEffect(() => {
    if (!enabled) return undefined;
    // The cadence lives in lib/remote-control; this hook only ties it to React.
    return startPullRequestRefresh(
      { workspaceLocalId, worktreeLocalId },
      () => refreshRef.current,
      document,
      () => pullRequestRefreshIntervalMs(statusRef.current),
    );
  }, [enabled, workspaceLocalId, worktreeLocalId]);
}
