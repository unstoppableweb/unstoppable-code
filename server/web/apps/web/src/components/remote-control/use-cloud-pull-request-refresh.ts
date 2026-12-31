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
  readonly enabled: boolean;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly refresh: (args: {
    workspaceLocalId: string;
    worktreeLocalId: string;
  }) => Promise<void>;
  readonly prStatus?: RemoteControlPrStatusEntity;
}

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
    return startPullRequestRefresh(
      { workspaceLocalId, worktreeLocalId },
      () => refreshRef.current,
      document,
      () => pullRequestRefreshIntervalMs(statusRef.current),
    );
  }, [enabled, workspaceLocalId, worktreeLocalId]);
}
