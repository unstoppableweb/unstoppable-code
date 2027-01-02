'use client';

import { useCallback, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type {
  RemoteControlProviderUsageEntry,
  RemoteControlProviderUsageProjection,
} from '@canopy/protocol/remote-control/shell';

export interface ProviderUsageRefreshOptions {
  readonly client: CanopyClient | null;
  readonly projection: RemoteControlProviderUsageProjection | undefined;
  readonly workspaceLocalId?: string;
  readonly disabled?: boolean;
  readonly onRefreshStart?: () => number;
  readonly onProjection?: (
    projection: RemoteControlProviderUsageProjection,
  ) => void;
  readonly onRefreshFailed?: (error: unknown, refreshToken?: number) => void;
  readonly keepOnProviderFailure?: (error: unknown) => boolean;
}

export interface ProviderUsageRefresh {
  readonly refresh: () => void;
  readonly refreshProviders: (providers: readonly string[]) => void;
  readonly refreshing: boolean;
  readonly failed: boolean;
}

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

export function useProviderUsageRefresh({
  client,
  projection,
  workspaceLocalId,
  disabled,
  onRefreshStart,
  onProjection,
  onRefreshFailed,
  keepOnProviderFailure,
}: ProviderUsageRefreshOptions): ProviderUsageRefresh {
  const signature = accountsSignature(projection);
  const [refreshState, setRefreshState] = useState<RefreshState | null>(null);
  const current = refreshState?.signature === signature ? refreshState : null;
  const refreshing = current?.refreshing === true;
  const refreshProviders = useCallback(
    (selection?: readonly string[]): void => {
      if (client === null || projection === undefined) return;
      if (disabled === true || (!selection && refreshing)) return;
      const providers: Array<
        RemoteControlProviderUsageEntry['provider'] | 'opencode'
      > = projection.providers
        .map((entry) => entry.provider)
        .filter((provider) => !selection || selection.includes(provider));
      if (!selection && projection.openCodeAccounts) providers.push('opencode');
      if (!providers.length) return;
      const refreshToken = onRefreshStart?.();
      if (!selection)
        setRefreshState({ signature, refreshing: true, failed: false });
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
            result.status === 'rejected' &&
            !(selection && keepOnProviderFailure?.(result.reason)),
        );
        const failed = rejected !== undefined;
        if (rejected !== undefined) {
          onRefreshFailed?.(rejected.reason, refreshToken);
        } else {
          for (const result of results) {
            if (result.status === 'fulfilled') {
              onProjection?.(result.value);
            }
          }
        }
        if (selection) return;
        setRefreshState((state) =>
          state?.signature === signature
            ? { signature, refreshing: false, failed }
            : state,
        );
      });
    },
    [
      client,
      projection,
      workspaceLocalId,
      disabled,
      refreshing,
      signature,
      onRefreshStart,
      onProjection,
      onRefreshFailed,
      keepOnProviderFailure,
    ],
  );
  const refresh = useCallback(() => refreshProviders(), [refreshProviders]);
  return {
    refresh,
    refreshProviders,
    refreshing,
    failed: current?.failed === true,
  };
}
