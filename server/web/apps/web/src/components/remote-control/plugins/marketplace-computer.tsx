'use client';

// ---------------------------------------------------------------------------
// The Marketplace's live computer (CAN-7442).
//
// Mounted once in the `/portal/plugins/*` layout, so the connection survives
// moving between the list and a detail page. It controls the computer this
// browser last selected on `/chat`, and never holds the attach itself: with no
// selected computer it opens no relay connection, and the pages stay
// read-only from the synced inventory.
//
// The computer's direct child is attached to a composite client with no cloud
// leg, which reports `installedItemStatus`, `installedItemUninstall` and
// `marketplacePluginInstall` only while the leg is live and may take
// commands. The composite is the pages' `CanopyClient` for those operations;
// the account client from the app shell stays the provider for everything
// else.
// ---------------------------------------------------------------------------

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import type { CanopyClient } from '@canopy/app-core';
import type { InstalledItemTarget } from '@canopy/protocol/installed-items';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import { useSelectedDirectComputerClient } from '@/components/chat/direct-remote-control-provider';
import { useDirectComputerChild } from '@/components/chat/use-direct-computer-child';
import type { WorkspacesCanopyClient } from '@/lib/canopy-client/workspaces-canopy-client';
import { resolveRemoteControlMode } from '@/lib/remote-control-direct/remote-control-mode';
import type { DirectState } from '@/lib/remote-control-direct/protocol';
import {
  createMarketplaceAddIntent,
  type AddIntentResolution,
  type MarketplacePluginTarget,
} from '@/lib/remote-control/marketplace-add-intent';
import {
  marketplaceReceiptDeviceId,
  replaceReconciledMarketplaceOverlay,
} from '@/lib/remote-control/marketplace-overlay-policy';
import {
  EMPTY_MARKETPLACE_OVERLAY,
  withInstalledPlugin,
  withRemovedTargets,
  type MarketplaceOverlayPlugin,
  type MarketplaceSessionOverlay,
} from './marketplace-session-overlay';

export {
  hasMarketplaceAddIntent,
  MARKETPLACE_ADD_INTENT_PARAM,
  marketplacePluginTargetKey,
  type MarketplacePluginTarget,
} from '@/lib/remote-control/marketplace-add-intent';

/** Where the selected computer's connection stands for the Marketplace. */
export type MarketplaceComputerConnection =
  /** No computer is selected: the pages are read-only, as before. */
  | 'none'
  /** A computer is selected and its connection is opening. */
  | 'opening'
  /** Live and able to take changes. */
  | 'live'
  /** Selected, but offline, refused or on a release without these channels. */
  | 'unavailable';

export interface MarketplaceComputer {
  /** The composite over the selected computer; null with none selected. */
  readonly client: CanopyClient | null;
  readonly deviceId: string | null;
  readonly connection: MarketplaceComputerConnection;
  /**
   * Changes whenever the computer, its session or the composite's view of
   * its link changes. Reads keyed on it are taken again.
   */
  readonly generation: string;
  /** Authorize one detail navigation from a list Add, returning its href. */
  readonly stageAddIntent: (
    href: string,
    target: MarketplacePluginTarget,
  ) => string | null;
  /** Resolve that navigation once, or keep it while the original leg opens. */
  readonly resolveAddIntent: (
    pathname: string,
    target: MarketplacePluginTarget | null,
    wait: boolean,
  ) => AddIntentResolution;
  /** Reconcile a receipt only for this provider and its current live leg. */
  readonly recordInstallReceipt: (plugin: MarketplaceOverlayPlugin) => void;
  readonly recordRemovalReceipt: (
    targets: readonly InstalledItemTarget[],
  ) => void;
}

const NO_COMPUTER: MarketplaceComputer = {
  client: null,
  deviceId: null,
  connection: 'none',
  generation: 'none',
  stageAddIntent: () => null,
  resolveAddIntent: () => 'none',
  recordInstallReceipt: () => undefined,
  recordRemovalReceipt: () => undefined,
};

const MarketplaceComputerContext =
  createContext<MarketplaceComputer>(NO_COMPUTER);

/** The selected computer, or {@link NO_COMPUTER} outside the provider. */
export function useMarketplaceComputer(): MarketplaceComputer {
  return useContext(MarketplaceComputerContext);
}

/**
 * Changes the computer confirmed this session, per computer, for the list and
 * the detail pages alike (`marketplace-session-overlay.ts`). Kept in memory
 * only: a reload reads the synced inventory and the live snapshot again.
 */
export interface MarketplaceOverlayStore {
  /** The overlay for `deviceId`, or the empty one. */
  readonly overlayFor: (deviceId: string | null) => MarketplaceSessionOverlay;
  readonly recordInstalled: (
    deviceId: string,
    plugin: MarketplaceOverlayPlugin,
  ) => void;
  readonly recordRemoved: (
    deviceId: string,
    targets: readonly InstalledItemTarget[],
  ) => void;
  /** Replaces the reconciled overlay unless another receipt changed it. */
  readonly replace: (
    deviceId: string,
    overlay: MarketplaceSessionOverlay,
    expected: MarketplaceSessionOverlay,
  ) => void;
}

const NO_OVERLAY_STORE: MarketplaceOverlayStore = {
  overlayFor: () => EMPTY_MARKETPLACE_OVERLAY,
  recordInstalled: () => undefined,
  recordRemoved: () => undefined,
  replace: () => undefined,
};

const MarketplaceOverlayContext =
  createContext<MarketplaceOverlayStore>(NO_OVERLAY_STORE);

/** This session's confirmed changes, or a no-op store outside the provider. */
export function useMarketplaceOverlay(): MarketplaceOverlayStore {
  return useContext(MarketplaceOverlayContext);
}

type OverlayByDevice = ReadonlyMap<string, MarketplaceSessionOverlay>;

function withDeviceOverlay(
  overlays: OverlayByDevice,
  deviceId: string,
  next: MarketplaceSessionOverlay,
): OverlayByDevice {
  if (overlays.get(deviceId) === next) return overlays;
  const updated = new Map(overlays);
  if (next.installed.length === 0 && next.removed.length === 0)
    updated.delete(deviceId);
  else updated.set(deviceId, next);
  return updated;
}

function useOverlayStore(): MarketplaceOverlayStore {
  const [overlays, setOverlays] = useState<OverlayByDevice>(() => new Map());
  const update = useCallback(
    (
      deviceId: string,
      change: (current: MarketplaceSessionOverlay) => MarketplaceSessionOverlay,
    ): void =>
      setOverlays((current) =>
        withDeviceOverlay(
          current,
          deviceId,
          change(current.get(deviceId) ?? EMPTY_MARKETPLACE_OVERLAY),
        ),
      ),
    [],
  );
  const recordInstalled = useCallback(
    (deviceId: string, plugin: MarketplaceOverlayPlugin): void =>
      update(deviceId, (current) => withInstalledPlugin(current, plugin)),
    [update],
  );
  const recordRemoved = useCallback(
    (deviceId: string, targets: readonly InstalledItemTarget[]): void =>
      update(deviceId, (current) => withRemovedTargets(current, targets)),
    [update],
  );
  const replace = useCallback(
    (
      deviceId: string,
      overlay: MarketplaceSessionOverlay,
      expected: MarketplaceSessionOverlay,
    ): void =>
      update(deviceId, (current) =>
        replaceReconciledMarketplaceOverlay(current, overlay, expected),
      ),
    [update],
  );
  return useMemo(
    (): MarketplaceOverlayStore => ({
      overlayFor: (deviceId) =>
        (deviceId === null ? undefined : overlays.get(deviceId)) ??
        EMPTY_MARKETPLACE_OVERLAY,
      recordInstalled,
      recordRemoved,
      replace,
    }),
    [overlays, recordInstalled, recordRemoved, replace],
  );
}

const DIRECT_ROUTES = { direct: true } as const;

function connectionOf(
  selected: boolean,
  modeKind: string,
  status: RemoteControlConnectionStatus,
  linkStatus: RemoteControlConnectionStatus | null,
): MarketplaceComputerConnection {
  if (!selected) return 'none';
  // The owner hasn't reported the computer yet.
  if (modeKind === 'checking') return 'opening';
  if (modeKind !== 'direct') return 'unavailable';
  if (status === 'active' && linkStatus === 'active') return 'live';
  if (status === 'inactive' || status === 'ended') return 'unavailable';
  return 'opening';
}

interface OpeningObservation {
  readonly deviceId: string | null;
  readonly owner: ReturnType<typeof useSelectedDirectComputerClient>['client'];
  readonly relay: DirectState['connection'] | null;
  readonly session: DirectState['computers'][number]['session'] | null;
  readonly status: RemoteControlConnectionStatus;
  readonly connection: MarketplaceComputerConnection;
}

/** Unlike the read generation, an opening attempt survives its first live status. */
function useOpeningAttempt(next: OpeningObservation): number {
  const [previous, setPrevious] = useState({ ...next, attempt: 0 });
  if (
    previous.deviceId === next.deviceId &&
    previous.owner === next.owner &&
    previous.relay === next.relay &&
    previous.session === next.session &&
    previous.status === next.status &&
    previous.connection === next.connection
  )
    return previous.attempt;

  // The child advances its read epoch as it first becomes active. An Add
  // belongs to the opening itself, and is invalidated on a loss or regression.
  const replaced =
    previous.deviceId !== next.deviceId ||
    (previous.owner !== null && previous.owner !== next.owner) ||
    (previous.relay !== next.relay &&
      (previous.relay === 'connected' ||
        next.relay === 'reconnecting' ||
        next.relay === 'suspended' ||
        next.relay === 'idle')) ||
    (previous.session === 'opening' &&
      next.session !== 'opening' &&
      next.session !== 'open') ||
    (previous.status === 'active' && next.status !== 'active') ||
    next.connection === 'unavailable';
  const attempt = previous.attempt + (replaced ? 1 : 0);
  setPrevious({ ...next, attempt });
  return attempt;
}

function useListAddIntent(
  attempt: number,
  connection: MarketplaceComputerConnection,
): Pick<MarketplaceComputer, 'stageAddIntent' | 'resolveAddIntent'> {
  const pathname = usePathname();
  const search = useSearchParams()?.toString() ?? '';
  const [intent] = useState(createMarketplaceAddIntent);
  useLayoutEffect(() => {
    intent.observe(attempt, pathname, search, window.location);
    return intent.clearRoute;
  }, [intent, attempt, pathname, search]);
  const stageAddIntent = useCallback(
    (href: string, target: MarketplacePluginTarget): string | null =>
      intent.stage(
        href,
        target,
        attempt,
        connection,
        pathname,
        window.location,
      ),
    [intent, attempt, connection, pathname],
  );
  const resolveAddIntent = useCallback(
    (
      path: string,
      target: MarketplacePluginTarget | null,
      wait: boolean,
    ): AddIntentResolution =>
      intent.resolve(path, target, wait, window.location),
    [intent],
  );
  return { stageAddIntent, resolveAddIntent };
}

export function MarketplaceComputerProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const direct = useSelectedDirectComputerClient();
  const mode = useMemo(
    () =>
      resolveRemoteControlMode({
        routes: DIRECT_ROUTES,
        browser: direct.browser,
        state: direct.state,
        selection: direct.selection,
        hostUnsupported: direct.hostUnsupported,
        connectFailure: direct.connectFailure,
        billingOn: false,
      }),
    [
      direct.browser,
      direct.state,
      direct.selection,
      direct.hostUnsupported,
      direct.connectFailure,
    ],
  );
  const computer = mode.kind === 'direct' ? mode.computer : null;
  const selectedId = direct.selection?.deviceId ?? null;
  const { child, childModule, status, epoch } = useDirectComputerChild({
    direct,
    computer,
  });

  const eligibleRef = useRef(false);
  useLayoutEffect(() => {
    eligibleRef.current = status === 'active';
    return () => {
      eligibleRef.current = false;
    };
  }, [status]);
  // The composite's own view of the leg: its capabilities follow it, so the
  // pages re-render when it changes. Keep each delivery with the child that
  // was attached when the composite subscribed to its status.
  const subscribedChild = useRef<CanopyClient | null>(null);
  const [remoteLink, setRemoteLink] = useState<{
    child: CanopyClient;
    status: RemoteControlConnectionStatus;
  } | null>(null);
  // Built once a computer is selected; loaded lazily so the Marketplace's
  // first load doesn't ship the composite to accounts that control none.
  const [composite, setComposite] = useState<WorkspacesCanopyClient | null>(
    null,
  );
  const wantsComposite = selectedId !== null;
  useEffect(() => {
    if (!wantsComposite || composite !== null) return undefined;
    let cancelled = false;
    void import('@/lib/canopy-client/workspaces-canopy-client').then(
      ({ createWorkspacesCanopyClient }) => {
        if (cancelled) return;
        setComposite(
          createWorkspacesCanopyClient({
            cloud: null,
            remote: null,
            // Read when a command is dispatched and by the capabilities
            // getter. Commit eligibility before the child's passive status
            // feed tells the composite that the leg is live.
            isRemoteCommandEligible: () => eligibleRef.current,
            onRemoteStatusChange: (next) => {
              const attached = subscribedChild.current;
              setRemoteLink(
                next !== null && attached !== null
                  ? { child: attached, status: next }
                  : null,
              );
            },
          }),
        );
      },
      () => undefined,
    );
    return (): void => {
      cancelled = true;
    };
  }, [wantsComposite, composite]);
  const overlayStore = useOverlayStore();
  const deviceId = computer?.deviceId ?? null;
  const authorityId =
    child !== null && deviceId !== null && childModule !== null
      ? childModule.directAuthorityId(deviceId)
      : null;
  // A new child's first render must not borrow the previous child's link or
  // dispatch through the composite before its attachment effect runs.
  const linkStatus =
    authorityId !== null && remoteLink !== null && remoteLink.child === child
      ? remoteLink.status
      : null;
  useEffect(() => {
    if (composite === null || child === null || authorityId === null)
      return undefined;
    subscribedChild.current = child;
    composite.setRemoteClient({ authorityId, client: child });
    // Detach, never dispose: the child is owned by the hook that built it.
    return () => {
      subscribedChild.current = null;
      composite.setRemoteClient(null);
    };
  }, [composite, child, authorityId]);

  const connection = connectionOf(
    selectedId !== null,
    mode.kind,
    status,
    linkStatus,
  );
  const attempt = useOpeningAttempt({
    deviceId: selectedId,
    owner: direct.client,
    relay: direct.state?.connection ?? null,
    session: computer?.session ?? null,
    status,
    connection,
  });
  const { stageAddIntent, resolveAddIntent } = useListAddIntent(
    attempt,
    connection,
  );
  const leg = useMemo(
    () => ({
      client: linkStatus === null ? null : composite,
      deviceId: selectedId,
      connection,
      generation: JSON.stringify([
        selectedId,
        attempt,
        epoch,
        status,
        linkStatus,
      ]),
      child,
    }),
    [
      selectedId,
      composite,
      connection,
      attempt,
      epoch,
      status,
      linkStatus,
      child,
    ],
  );
  const currentLeg = useRef<typeof leg | null>(null);
  useLayoutEffect(() => {
    currentLeg.current = leg;
    return () => {
      currentLeg.current = null;
    };
  }, [leg]);
  const { recordInstalled, recordRemoved } = overlayStore;
  const liveReceiptDeviceId = useCallback(
    () => marketplaceReceiptDeviceId(currentLeg.current, leg),
    [leg],
  );
  const recordInstallReceipt = useCallback(
    (plugin: MarketplaceOverlayPlugin): void => {
      const deviceId = liveReceiptDeviceId();
      if (deviceId !== null) recordInstalled(deviceId, plugin);
    },
    [liveReceiptDeviceId, recordInstalled],
  );
  const recordRemovalReceipt = useCallback(
    (targets: readonly InstalledItemTarget[]): void => {
      const deviceId = liveReceiptDeviceId();
      if (deviceId !== null) recordRemoved(deviceId, targets);
    },
    [liveReceiptDeviceId, recordRemoved],
  );
  const value = useMemo(
    (): MarketplaceComputer =>
      leg.deviceId === null
        ? NO_COMPUTER
        : {
            client: leg.client,
            deviceId: leg.deviceId,
            connection: leg.connection,
            generation: leg.generation,
            stageAddIntent,
            resolveAddIntent,
            recordInstallReceipt,
            recordRemovalReceipt,
          },
    [
      leg,
      stageAddIntent,
      resolveAddIntent,
      recordInstallReceipt,
      recordRemovalReceipt,
    ],
  );
  return (
    <MarketplaceComputerContext.Provider value={value}>
      <MarketplaceOverlayContext.Provider value={overlayStore}>
        {children}
      </MarketplaceOverlayContext.Provider>
    </MarketplaceComputerContext.Provider>
  );
}
