'use client';

import { useCallback, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import type { CanopyClient } from '@canopy/app-core';
import type { RemoteControlProviderUsageProjection } from '@canopy/protocol/remote-control/shell';
import {
  buildSidebarAccountUsage,
  sidebarUsageSourcesFromProjection,
  type SidebarAccountUsage,
} from '@canopy/ui-app';
import { useProviderUsageRefresh } from '@canopy/ui-app/provider-quotas';
import {
  isRetryableUsageOutage,
  type DirectProviderUsageControls,
} from './use-direct-provider-usage';

export function useSidebarAccountUsage({
  projection,
  client,
  controls,
  commandsDisabled,
}: {
  readonly projection: RemoteControlProviderUsageProjection | undefined;
  readonly client: CanopyClient | null;
  readonly controls: DirectProviderUsageControls | undefined;
  readonly commandsDisabled: boolean;
}): SidebarAccountUsage | null {
  const router = useRouter();
  const refreshClient =
    client !== null &&
    !commandsDisabled &&
    client.capabilities.providerQuotas === true &&
    controls !== undefined &&
    !controls.hostOutdated
      ? client
      : null;
  const handleRefreshFailure = controls?.handleRefreshFailure;
  const load = controls?.load;
  const onRefreshFailed = useCallback(
    (error: unknown, refreshToken?: number): void => {
      handleRefreshFailure?.(error, refreshToken);
      load?.();
    },
    [handleRefreshFailure, load],
  );
  const { refreshProviders } = useProviderUsageRefresh({
    client: refreshClient,
    projection,
    keepOnProviderFailure: isRetryableUsageOutage,
    ...(controls === undefined
      ? {}
      : {
          onRefreshStart: controls.beginRefresh,
          onProjection: controls.apply,
        }),
    onRefreshFailed,
  });
  const snapshot = useMemo(
    () =>
      projection === undefined
        ? null
        : buildSidebarAccountUsage(
            sidebarUsageSourcesFromProjection(projection),
          ),
    [projection],
  );
  const canRefresh = refreshClient !== null;
  return useMemo(
    (): SidebarAccountUsage | null =>
      snapshot === null || snapshot.accounts.length === 0
        ? null
        : {
            accounts: snapshot.accounts,
            onManage: () => router.push('/account'),
            ...(canRefresh ? { onOpen: refreshProviders } : {}),
          },
    [snapshot, router, canRefresh, refreshProviders],
  );
}
