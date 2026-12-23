'use client';

import { useCallback, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type {
  RemoteControlProviderUsageEntry,
  RemoteControlProviderUsageProjection,
} from '@canopy/protocol/remote-control/shell';

export interface ProviderUsageRefreshOptions {
  /** The client that answers `providerUsage.refresh`; null offers none. */
  readonly client: CanopyClient | null;
  readonly projection: RemoteControlProviderUsageProjection | undefined;
  /** Routes the refresh to a workspace's host, when the client needs one. */
  readonly workspaceLocalId?: string;
  readonly disabled?: boolean;
  /** Captures a host version token when the refresh starts. */
  readonly onRefreshStart?: () => number;
  /** Receives each projection the refresh answered. */
  readonly onProjection?: (
    projection: RemoteControlProviderUsageProjection,
  ) => void;
  /** Called when the refresh fails so the host can clear stale data. */
  readonly onRefreshFailed?: (error: unknown, refreshToken?: number) => void;
}

export interface ProviderUsageRefresh {
  readonly refresh: () => void;
  readonly refreshing: boolean;
  /** The last refresh of the accounts shown failed. */
  readonly failed: boolean;
}

/**
 * Which accounts a projection shows. A refresh started for one set of
 * accounts neither blocks nor reports a failure for the next.
 */
function accountsSignature(
  projection: RemoteControlProviderUsageProjection | undefined,
): string {
  return (projection?.providers ?? [])
    .map(
      (entry) =>
        `${entry.provider}:${entry.authState}:${entry.accountLabel ?? entry.accountEmail ?? ''}`,
    )
    .join('|');
}

interface RefreshState {
  readonly signature: string;
  readonly refreshing: boolean;
  readonly failed: boolean;
}

/**
 * A paired computer's usage Refresh, shared by the Usage panel and the web
 * sidebar's usage card (CAN-10864): one refresh reads every group again,
 * each provider then OpenCode, and applies the answers only when all of them
 * succeeded.
 */
export function useProviderUsageRefresh({
  client,
  projection,
  workspaceLocalId,
  disabled,
  onRefreshStart,
  onProjection,
  onRefreshFailed,
}: ProviderUsageRefreshOptions): ProviderUsageRefresh {
  const signature = accountsSignature(projection);
  const [refreshState, setRefreshState] = useState<RefreshState | null>(null);
  const current = refreshState?.signature === signature ? refreshState : null;
  const refreshing = current?.refreshing === true;
  const refresh = useCallback((): void => {
    if (client === null || projection === undefined) return;
    if (disabled === true || refreshing) return;
    const refreshToken = onRefreshStart?.();
    setRefreshState({ signature, refreshing: true, failed: false });
    const providers: Array<
      RemoteControlProviderUsageEntry['provider'] | 'opencode'
    > = projection.providers.map((entry) => entry.provider);
    if (projection.openCodeAccounts) providers.push('opencode');
    void Promise.allSettled(
      providers.map((provider) =>
        client.command('providerUsage.refresh', {
          ...(workspaceLocalId === undefined ? {} : { workspaceLocalId }),
          provider,
        }),
      ),
    ).then((results) => {
      const rejected = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      );
      const failed = rejected !== undefined;
      // Only apply fulfilled projections when the whole refresh batch
      // succeeded; if any sibling rejected (for example after a host
      // cutover), skip partial projection updates so `onRefreshFailed`
      // clears stale state cleanly.
      if (rejected !== undefined) {
        onRefreshFailed?.(rejected.reason, refreshToken);
      } else {
        for (const result of results) {
          if (result.status === 'fulfilled') {
            onProjection?.(result.value);
          }
        }
      }
      setRefreshState((state) =>
        state?.signature === signature
          ? { signature, refreshing: false, failed }
          : state,
      );
    });
  }, [
    client,
    projection,
    workspaceLocalId,
    disabled,
    refreshing,
    signature,
    onRefreshStart,
    onProjection,
    onRefreshFailed,
  ]);
  return { refresh, refreshing, failed: current?.failed === true };
}
