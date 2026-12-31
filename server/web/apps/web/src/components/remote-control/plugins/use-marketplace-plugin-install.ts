'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import type { InstalledItemsChangedEvent } from '@canopy/app-core';
import { CURATED_PLUGIN_MARKETPLACE_ID } from '@canopy/protocol/plugins/catalog';
import {
  REMOTE_PLUGIN_INSTALL_FAILED_MESSAGE,
  REMOTE_PLUGIN_SOURCE_MISMATCH,
  browserPluginInstallError,
} from '@canopy/protocol/plugins/remote-install';
import {
  hostOutdatedMessage,
  useClientInstalledItemStatuses,
} from '@canopy/ui-app/installed-items';
import { useRemoteControlToastStore } from '@/components/remote-control/notifications/remote-control-toast-context';
import {
  MARKETPLACE_ADD_INTENT_PARAM,
  hasMarketplaceAddIntent,
  marketplacePluginTargetKey,
  useMarketplaceComputer,
  type MarketplacePluginTarget,
} from './marketplace-computer';

export type { MarketplacePluginTarget } from './marketplace-computer';

export const PLUGIN_INSTALL_OUTCOME_UNKNOWN =
  "Your computer didn't answer in time. Check the desktop app to see whether the plugin was added.";

export const PLUGIN_INSTALL_DESKTOP_ONLY =
  'This plugin can only be added from the desktop app.';

const CURATED_INSTALL_PROVIDERS = ['claude', 'codex'] as const;

export interface MarketplacePluginInstall {
  readonly installation: 'loading' | 'installed' | 'not-installed';
  readonly busy: boolean;
  readonly install: () => void;
}

function installFailureMessage(error: unknown): string {
  const outdated = hostOutdatedMessage(error);
  if (outdated !== null) return outdated;
  const message = error instanceof Error ? error.message : '';
  if (message === REMOTE_PLUGIN_SOURCE_MISMATCH)
    return PLUGIN_INSTALL_DESKTOP_ONLY;
  if (
    message === REMOTE_PLUGIN_INSTALL_FAILED_MESSAGE ||
    browserPluginInstallError(message) === message
  )
    return message;
  return PLUGIN_INSTALL_OUTCOME_UNKNOWN;
}

type RefreshSnapshot = () => Promise<boolean>;
type AddRefreshTrigger = 'push' | 'settlement';

function createAddRefresh(isCurrent: () => boolean) {
  let first: Promise<boolean> | null = null;
  let matchedPush = false;
  return (trigger: AddRefreshTrigger, refresh: RefreshSnapshot): void => {
    if (trigger === 'push') {
      if (matchedPush) {
        void refresh();
        return;
      }
      matchedPush = true;
    }
    if (first === null) {
      first = refresh();
      return;
    }
    void first.then((succeeded) => {
      if (!succeeded && isCurrent()) void refresh();
    });
  };
}

function stripAddIntent(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete(MARKETPLACE_ADD_INTENT_PARAM);
  window.history.replaceState(window.history.state, '', url.toString());
}

export function useMarketplacePluginInstall(
  target: MarketplacePluginTarget | null,
  displayName: string,
): MarketplacePluginInstall | null {
  const computer = useMarketplaceComputer();
  const {
    client,
    connection,
    deviceId,
    generation,
    resolveAddIntent,
    recordInstallReceipt,
  } = computer;
  const pathname = usePathname();
  const search = useSearchParams()?.toString() ?? '';
  const targetKey = target === null ? null : marketplacePluginTargetKey(target);
  const currentDetail = useRef<object | null>(null);
  useLayoutEffect(() => {
    currentDetail.current = {};
    return () => {
      currentDetail.current = null;
    };
  }, [deviceId, pathname, targetKey]);
  const scope = useMemo(
    () => ({ client, connection, deviceId, generation, pathname, targetKey }),
    [client, connection, deviceId, generation, pathname, targetKey],
  );
  const current = useRef<{
    scope: typeof scope;
    canStart: boolean;
    installed: boolean | undefined;
    refresh: () => void;
  } | null>(null);
  const ownRefresh = useRef<{
    scope: typeof scope;
    token: string;
    requestRead: ReturnType<typeof createAddRefresh>;
  } | null>(null);
  useLayoutEffect(() => {
    return () => {
      ownRefresh.current = null;
    };
  }, [scope]);
  const onStatusChange = useCallback(
    (event: InstalledItemsChangedEvent, refresh: RefreshSnapshot): void => {
      const own = ownRefresh.current;
      if (
        own === null ||
        current.current?.scope !== own.scope ||
        window.location.pathname !== own.scope.pathname ||
        event.installRefreshToken !== own.token
      ) {
        void refresh();
        return;
      }
      own.requestRead('push', refresh);
    },
    [],
  );
  const toasts = useRemoteControlToastStore();
  const status = useClientInstalledItemStatuses({
    client,
    unsupportedReason: '',
    generation,
    onStatusChange,
  });
  const capable =
    connection === 'live' &&
    target !== null &&
    client !== null &&
    client.capabilities.marketplacePluginInstall === true;
  const hostOutdated =
    status.state.kind === 'unsupported' && status.state.reason !== ''
      ? status.state.reason
      : null;
  const readFailed =
    status.state.kind === 'error' ? status.state.message : null;
  const offered = capable && hostOutdated === null && readFailed === null;
  const marketplaceId =
    target === null
      ? null
      : target.kind === 'curated'
        ? CURATED_PLUGIN_MARKETPLACE_ID
        : target.marketplaceId;
  const pluginName = target?.pluginName.toLowerCase() ?? null;
  const snapshot =
    status.state.kind === 'ready' ? status.state.snapshot : undefined;
  const installed =
    snapshot === undefined
      ? undefined
      : snapshot.items.some(
          (item) =>
            item.target.kind === 'plugin' &&
            item.target.marketplaceId === marketplaceId &&
            [item.target.pluginName, item.listingName].some(
              (name) => name?.toLowerCase() === pluginName,
            ),
        );
  const installation =
    installed === undefined
      ? 'loading'
      : installed
        ? 'installed'
        : 'not-installed';

  const { refresh, refreshAndReport } = status;
  const canStart = offered && installation === 'not-installed';
  useLayoutEffect(() => {
    current.current = { scope, canStart, installed, refresh };
    return () => {
      current.current = null;
    };
  }, [scope, canStart, installed, refresh]);
  const [busyScope, setBusyScope] = useState<typeof scope | null>(null);
  const inFlight = useRef<typeof scope | null>(null);
  const install = useCallback((): void => {
    const isCurrent = (): boolean =>
      current.current?.scope === scope && window.location.pathname === pathname;
    if (
      !isCurrent() ||
      inFlight.current === scope ||
      current.current?.canStart !== true ||
      client === null ||
      client.capabilities.marketplacePluginInstall !== true ||
      target === null ||
      deviceId === null
    )
      return;
    const detail = currentDetail.current;
    inFlight.current = scope;
    setBusyScope(scope);
    const token =
      target.kind === 'catalog' ? globalThis.crypto?.randomUUID?.() : undefined;
    const own =
      token === undefined
        ? null
        : {
            scope,
            token,
            requestRead: createAddRefresh(
              () => isCurrent() && ownRefresh.current?.token === token,
            ),
          };
    ownRefresh.current = own;
    let succeeded = false;
    const request =
      target.kind === 'curated'
        ? client
            .command('plugins.installBuiltIn', {
              marketplaceId: CURATED_PLUGIN_MARKETPLACE_ID,
              pluginName: target.pluginName,
              providers: CURATED_INSTALL_PROVIDERS,
            })
            .then(({ plugin }) => plugin)
        : client.command('plugins.install', {
            marketplaceId: target.marketplaceId,
            pluginName: target.pluginName,
            ...(token === undefined ? {} : { installRefreshToken: token }),
          });
    void request
      .then(
        (plugin) => {
          recordInstallReceipt({
            marketplaceId: plugin.marketplaceId,
            pluginName: plugin.name,
          });
          if (!isCurrent()) {
            const active = current.current;
            if (
              active !== null &&
              active.installed !== true &&
              active.scope.connection === 'live' &&
              active.scope.client !== null &&
              active.scope.deviceId === deviceId &&
              active.scope.pathname === pathname &&
              window.location.pathname === pathname &&
              active.scope.targetKey === scope.targetKey &&
              plugin.marketplaceId === marketplaceId &&
              plugin.name.toLowerCase() === pluginName
            )
              active.refresh();
            return;
          }
          succeeded = true;
          toasts.add({ type: 'success', message: `Added ${displayName}.` });
        },
        (error: unknown) => {
          if (
            detail === null ||
            currentDetail.current !== detail ||
            window.location.pathname !== pathname
          )
            return;
          toasts.add({ type: 'error', message: installFailureMessage(error) });
        },
      )
      .finally(() => {
        if (!isCurrent() || inFlight.current !== scope) return;
        inFlight.current = null;
        setBusyScope(null);
        if (succeeded && own !== null && ownRefresh.current === own) {
          own.requestRead('settlement', refreshAndReport);
          return;
        }
        if (own !== null && ownRefresh.current === own)
          ownRefresh.current = null;
        refresh();
      });
  }, [
    client,
    target,
    deviceId,
    pathname,
    scope,
    toasts,
    displayName,
    marketplaceId,
    pluginName,
    refresh,
    refreshAndReport,
    recordInstallReceipt,
  ]);

  const snapshotPending =
    status.state.kind === 'loading' ||
    (status.state.kind === 'unsupported' && status.state.reason === '');
  useEffect(() => {
    if (
      pathname === null ||
      window.location.pathname !== pathname ||
      new URLSearchParams(window.location.search).toString() !== search
    )
      return;
    const wait =
      target !== null &&
      (connection === 'opening' ||
        (connection === 'live' && (!capable || snapshotPending)));
    const intent = resolveAddIntent(pathname, target, wait);
    if (
      !hasMarketplaceAddIntent(search) ||
      intent === 'waiting' ||
      intent === 'stale'
    )
      return;
    stripAddIntent();
    if (intent !== 'ready' || connection !== 'live' || !capable) return;
    const unavailable = hostOutdated ?? readFailed;
    if (unavailable !== null) {
      toasts.add({ type: 'error', message: unavailable });
      return;
    }
    if (installation === 'not-installed') install();
  }, [
    connection,
    generation,
    pathname,
    search,
    resolveAddIntent,
    target,
    capable,
    snapshotPending,
    hostOutdated,
    readFailed,
    installation,
    install,
    toasts,
  ]);

  if (!offered) return null;
  return { installation, busy: busyScope === scope, install };
}
