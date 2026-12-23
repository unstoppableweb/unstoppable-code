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
import type { DirectProviderUsageControls } from './use-direct-provider-usage';

/**
 * The account row's usage line and card on web (CAN-10864): the paired
 * computer's usage, derived by the builder desktop shares. Null, so no
 * line, without a computer's usage or with no account to list.
 *
 * Web has no sign-in for the computer's accounts, so the card offers no
 * Log in; Manage opens the account settings the rail's gear opens. Refresh
 * is the Usage panel's, offered only while the computer takes commands and
 * reads quotas. A refresh that fails withdraws the unverified usage, as the
 * panel's does (CAN-9909), and reads it once more, so the line comes back
 * when the computer answers.
 */
export function useSidebarAccountUsage({
  projection,
  client,
  controls,
  commandsDisabled,
}: {
  /** The gated shell state's usage: absent while no computer's leg shows. */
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
  const { refresh, refreshing } = useProviderUsageRefresh({
    client: refreshClient,
    projection,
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
            updatedAt: snapshot.updatedAt,
            onManage: () => router.push('/account'),
            ...(canRefresh ? { onRefresh: refresh, refreshing } : {}),
          },
    [snapshot, router, canRefresh, refresh, refreshing],
  );
}
