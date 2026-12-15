'use client';

// ---------------------------------------------------------------------------
// Installing a Marketplace plugin on the selected computer (CAN-7442).
//
// A catalog plugin installs from the source the computer has stored for it;
// a curated plugin installs from the computer's curated marketplace for both
// providers. The browser never names a source. Installed state comes from
// the computer's live installed-item snapshot, so it is unknown until that
// snapshot loads and never guessed from the synced inventory.
// ---------------------------------------------------------------------------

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

/**
 * Shown when the connection dropped or timed out before the computer
 * answered: the plugin may or may not have been added.
 */
export const PLUGIN_INSTALL_OUTCOME_UNKNOWN =
  "Your computer didn't answer in time. Check the desktop app to see whether the plugin was added.";

/** Shown when the computer has no source it may install the plugin from. */
export const PLUGIN_INSTALL_DESKTOP_ONLY =
  'This plugin can only be added from the desktop app.';

/** The providers a curated install asks for; the computer skips the rest. */
const CURATED_INSTALL_PROVIDERS = ['claude', 'codex'] as const;

export interface MarketplacePluginInstall {
  /** Install state for the detail page's primary action. */
  readonly installation: 'loading' | 'installed' | 'not-installed';
  readonly busy: boolean;
  readonly install: () => void;
}

/** What the user reads for a failed install. */
function installFailureMessage(error: unknown): string {
  const outdated = hostOutdatedMessage(error);
  if (outdated !== null) return outdated;
  const message = error instanceof Error ? error.message : '';
  // The computer has no stored source it may install from. Its message
  // speaks to a controller on the desktop; from the web, the plugin can only
  // be added there (a plugin inside its marketplace's repository, F3).
  if (message === REMOTE_PLUGIN_SOURCE_MISMATCH)
    return PLUGIN_INSTALL_DESKTOP_ONLY;
  // The computer's other fixed messages and its generic failure pass
  // through; a dropped connection or timeout leaves the outcome unknown.
  if (
    message === REMOTE_PLUGIN_INSTALL_FAILED_MESSAGE ||
    browserPluginInstallError(message) === message
  )
    return message;
  return PLUGIN_INSTALL_OUTCOME_UNKNOWN;
}

type RefreshSnapshot = () => Promise<boolean>;
type AddRefreshTrigger = 'push' | 'settlement';

/**
 * The matched trigger joins the first refresh, which follows any newer read
 * that took over the displayed status. Retry that outcome at most once.
 */
function createAddRefresh(isCurrent: () => boolean) {
  let first: Promise<boolean> | null = null;
  let matchedPush = false;
  return (trigger: AddRefreshTrigger, refresh: RefreshSnapshot): void => {
    if (trigger === 'push') {
      if (matchedPush) {
        // Only one notice belongs to this pair. Later publications are reads
        // in their own right, even if another caller reused the UUID.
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

/**
 * The selected computer's install of one plugin, or null when the computer
 * can't install it (none selected, not live, on an older release, or its
 * status read failed). The page then keeps its pairing Add.
 * A row's add intent starts the install at
 * most once, after the connection is live and the snapshot has loaded.
 */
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
  // A rejection belongs to the committed detail, not the connection that
  // carried the Add. A route, listing or computer change retires that detail.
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
  // At most one marker for this mounted detail, never shared across views.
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
  // A computer on an older release refuses the status read with its update
  // message (the hook's own reason is empty, so a non-empty one is the
  // host's); it can't install from here either. Without a snapshot the
  // install state is unknown, so after a failed read the page also keeps its
  // Add until a later read succeeds.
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
  // Plugin names compare case-insensitively, as installed-item identity does
  // (`normalizeInstalledItemRef`) and as the computer's install lookup does.
  const pluginName = target?.pluginName.toLowerCase() ?? null;
  const snapshot =
    status.state.kind === 'ready' ? status.state.snapshot : undefined;
  // A plugin can be listed under one name and installed under another; the
  // computer reports the listing it was added from (CAN-9996).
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
          // The mounted provider can show a confirmed Add on the list even
          // after this detail closes. Only detail feedback and reads go below.
          recordInstallReceipt({
            marketplaceId: plugin.marketplaceId,
            pluginName: plugin.name,
          });
          if (!isCurrent()) {
            // A legacy host may not send a push. Read the returned detail's
            // live source if it has not confirmed the install, without
            // joining its Add's token or settlement.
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
        // Preserve the existing read on rejection without consuming a late
        // push: it may be the first evidence that the install committed.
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

  // Until the status source attaches, the shared hook briefly reports
  // `unsupported` with the empty reason: that is still loading.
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
    // Wait for the snapshot, unless its read failed or was refused. The
    // leg's capabilities can trail its live status by a commit, so a live
    // leg without them waits too. A page with nothing to install drops it.
    const wait =
      target !== null &&
      (connection === 'opening' ||
        (connection === 'live' && (!capable || snapshotPending)));
    // Match the list's one-shot authorization, not just the URL marker.
    // Consume it before sending so a refresh, Back or remount cannot replay it.
    const intent = resolveAddIntent(pathname, target, wait);
    if (
      !hasMarketplaceAddIntent(search) ||
      intent === 'waiting' ||
      intent === 'stale'
    )
      return;
    stripAddIntent();
    if (intent !== 'ready' || connection !== 'live' || !capable) return;
    // The row's Add was not carried out: say why rather than drop it.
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
