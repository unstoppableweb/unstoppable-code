import { app, type BrowserWindow } from 'electron';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { LiveShareHostScope } from '@canopy/protocol/canopy-core';
import type {
  LiveShareOwnerPerson,
  LiveShareViewerEvent,
} from '@canopy/protocol/live-share';
import type { LiveShareHelloPerson } from '@canopy/protocol/remote-control';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { getFeatureFlagService } from '../feature-flags';
import { showOsNotification } from '../ipc/os-notifications';
import {
  getCanopyCloudCredentials,
  peekCanopyCloudAccount,
  peekCanopyCloudAccountId,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendToAllWindows } from '../lib/window-send';
import {
  fetchLiveShareRelayToken,
  getRemoteControlRuntime,
} from '../remote-control/electron-remote-control';
import { RelayClient } from '../remote-control/transport/relay-client';
import { setLiveShareEntryRemovalHandler } from './entry-removal';
import { LiveShareHosting } from './hosting';
import { LiveShareOwnerService } from './owner-service';
import { LiveShareOwnerActivity } from './owner-activity';
import { LiveSharePresenceNotices } from './presence-notices';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { desktopChatReader } from '../canopy-runtime/desktop-runtime-identity';
import type { LiveShareOwnerLayoutOptions } from './owner-layout';
import {
  LiveShareViewerService,
  type LiveShareViewerServiceOptions,
} from './viewer-service';
import { LIVE_SHARE_WEB_CORE } from './web-core-calls';
import { subscribeSharedWithMeSignals } from './shared-with-me-signals';
import { LiveShareMediaSource, setLiveShareMediaSource } from './media-source';
import {
  LiveShareFollowedBrowsers,
  setLiveShareFollowedBrowsers,
  type FollowedPartition,
  type FollowedProxy,
} from './followed-browser';
import { getBrowserService } from '../browser/browser-service-registry';
import {
  readProjectIndexSnapshot,
  readProjectWorktree,
} from '../project-discovery/sources';
import { resolveWorktreeRepoPath } from '../lib/worktree-repo-path';
import { realpath } from 'node:fs/promises';

/*
 * Live share on this desktop (CAN-10120): the host side Remote Control's
 * relay carries, the owner's Share dialog and the viewer's "Shared with
 * you". Nothing runs at startup beyond a deferred list read, so launch cost
 * is unchanged for people who don't use it.
 */

/**
 * The owner's own chat events, read to report a shared entry's activity
 * (CAN-10740); never offered to a viewer. A read-only main feature, so the
 * dispatcher serves it wherever the chats are hosted: in process, or on
 * core-daemon after the agent-host flip.
 */
const OWNER_ACTIVITY_READER = desktopChatReader('live-share-activity');

/** Startup work waits this long, off the launch path. */
const STARTUP_DELAY_MS = 8_000;

function flagEnabled(): boolean {
  try {
    return getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyLiveShare.key,
    );
  } catch {
    return false;
  }
}

function signedIn(): boolean {
  const account = peekCanopyCloudAccount();
  return (
    account !== null && account.apiKey.length > 0 && !isGuestAccount(account)
  );
}

/**
 * A shared worktree's own name ("tarsier") for the viewer's "Shared with
 * you" row (CAN-10561). A Cowork Work Entry, titled by its own row, gives
 * its project's name ("Support") there instead (CAN-10742).
 */
async function liveShareEntryName(
  scope: LiveShareHostScope,
): Promise<string | undefined> {
  // A failed read rejects, as the worktree's does; the host transport drops
  // the optional name then (`.catch(() => undefined)`) and the hello stands.
  if (scope.kind === 'coworkEntry')
    return (await readProjectIndexSnapshot(scope.projectId)).entry?.name;
  const worktree = await readProjectWorktree(scope.projectId, scope.entryId);
  return worktree?.displayName || undefined;
}

/**
 * The folder a shared worktree's scripts run in, for the dev-server tunnel
 * (CAN-10565). A Cowork work entry has none: its dev servers aren't
 * followed in v1.
 */
async function liveShareEntryRoots(
  scope: LiveShareHostScope,
): Promise<readonly string[]> {
  if (scope.kind !== 'worktree') return [];
  return [
    await realpath(
      resolveWorktreeRepoPath({
        projectId: scope.projectId,
        worktreeId: scope.entryId,
      }),
    ),
  ];
}

/** The signed-in account's id, or null while signed out. */
function ownerAccountId(): string | null {
  return signedIn() ? (peekCanopyCloudAccountId() ?? null) : null;
}

/** Bounded diagnostics only: never emails, titles or ids. */
function log(message: string, details?: unknown): void {
  logMainProcessWarn(`[live-share] ${message}`, details);
}

export interface LiveShare {
  readonly hosting: LiveShareHosting;
  readonly owner: LiveShareOwnerService;
  readonly viewer: LiveShareViewerService;
}

let instance: LiveShare | null = null;

export function getLiveShare(): LiveShare | null {
  return instance;
}

/** What the owner's layout publish needs (CAN-10565). */
export function liveShareOwnerLayoutOptions(
  liveShare: LiveShare,
): LiveShareOwnerLayoutOptions {
  return {
    flagEnabled,
    signedIn,
    shown: liveShare.hosting.shownDevServers,
    log,
  };
}

/** Composes live share; call before Remote Control so its relay can carry it. */
export function initializeLiveShare(options: {
  getMainWindow: () => BrowserWindow | null;
}): LiveShare {
  if (instance) return instance;
  let owner: LiveShareOwnerService | null = null;
  let notices: LiveSharePresenceNotices | null = null;
  let activity: LiveShareOwnerActivity | null = null;
  const hosting = new LiveShareHosting({
    flagEnabled,
    ownerAccountId,
    reconcileRelay: (): void => {
      void getRemoteControlRuntime()?.service.reconcile();
    },
    onPresenceChange: (): void => {
      const event: LiveShareViewerEvent = { type: 'ownerPresenceChanged' };
      sendToAllWindows(IPC_CHANNELS.liveShareEvent, event);
      notices?.changed();
    },
    // Web deletes ended shares still owe are retried with each refresh.
    onRefreshed: (): void => {
      if (owner && signedIn()) void owner.retryEndedSharesAfterRefresh();
      activity?.sync();
      notices?.changed();
    },
    // A share whose entry went without ending it leaves its viewers' lists
    // once a viewer reaches this computer (CAN-10738).
    onViewerSeen: (): void => {
      if (owner) void owner.sweepSoon();
    },
    entryName: liveShareEntryName,
    entryRoots: liveShareEntryRoots,
    // Who the share's people are, from the owner's last read of the web.
    people: (scope): Promise<readonly LiveShareHelloPerson[]> =>
      owner?.people(scope) ?? Promise.resolve([]),
    log,
  });
  owner = new LiveShareOwnerService({
    web: LIVE_SHARE_WEB_CORE,
    hosting,
    flagEnabled,
    ownerAccountId,
    hostDeviceId: async (): Promise<string> => {
      const runtime = getRemoteControlRuntime();
      if (!runtime) throw new Error('Remote Control is not ready.');
      return runtime.service.thisRelayDeviceId();
    },
    log,
  });
  const ownerForNotices = owner;
  // "Sergii joined" and "Sergii left" in the owner's windows (CAN-10740).
  notices = new LiveSharePresenceNotices({
    shares: (): ReturnType<LiveShareHosting['hostedShares']> =>
      hosting.hostedShares(),
    viewingNow: (shareId): readonly string[] => hosting.viewingNow(shareId),
    people: async (share): Promise<readonly LiveShareOwnerPerson[]> => {
      const result = await ownerForNotices.viewing(share);
      return result.ok ? result.state.people : [];
    },
    emit: (notice): void =>
      sendToAllWindows(IPC_CHANNELS.liveShareEvent, notice),
    log,
  });
  // Viewers' unread dots: a shared entry's activity reaches the web
  // (CAN-10740).
  activity = new LiveShareOwnerActivity({
    shares: (): ReturnType<LiveShareHosting['hostedShares']> =>
      hosting.hostedShares(),
    watch: async (entry, onItem, onEnd): Promise<() => void> => {
      let closed = false;
      const handle = await getDesktopCanopyRuntime().openStream(
        'core.chat.events',
        { scope: { projectId: entry.projectId, worktreeId: entry.entryId } },
        {
          caller: OWNER_ACTIVITY_READER,
          onFrame: (frame) => {
            if (closed) return;
            if (frame.kind === 'item') onItem(frame.item);
            else onEnd();
          },
        },
      );
      return (): void => {
        closed = true;
        handle.close();
      };
    },
    touch: (shareId): Promise<boolean> =>
      LIVE_SHARE_WEB_CORE.touchShare(shareId),
    log,
  });
  let followed: LiveShareFollowedBrowsers | null = null;
  // The view's PDFs, Office files and videos, read in ranges (CAN-10565).
  const media = new LiveShareMediaSource({
    readRange: (
      grantId,
      request,
    ): ReturnType<LiveShareViewerService['readRange']> =>
      viewer.readRange(grantId, request),
  });
  setLiveShareMediaSource(media);
  const viewer = new LiveShareViewerService({
    web: LIVE_SHARE_WEB_CORE,
    identity: async (): ReturnType<
      LiveShareViewerServiceOptions['identity']
    > => {
      const runtime = getRemoteControlRuntime();
      if (!runtime) throw new Error('Remote Control is not ready.');
      return runtime.service.liveShareViewerIdentity();
    },
    fetchToken: fetchLiveShareRelayToken,
    isRemoval: (error): boolean =>
      error instanceof CanopyCloudClientError &&
      (error.status === 403 || error.serverCode === 'live_share_unavailable'),
    createRelay: (relayOptions): RelayClient => new RelayClient(relayOptions),
    emit: (event): void => sendToAllWindows(IPC_CHANNELS.liveShareEvent, event),
    notify: (share): void => {
      // D9: a banner for each new share; the name is the owner's display
      // name as the web core returns it. Live collaboration, not "share"
      // (CAN-10741).
      showOsNotification(
        {
          id: `live-share:${share.grantId}`,
          title: `${share.owner.name} invited you to collaborate live`,
          body: share.title,
        },
        options.getMainWindow,
      );
    },
    signedIn,
    // The web says when this person's list changes (CAN-10738), so a new
    // invite or an ended share shows within seconds.
    signals: (onSignal): (() => void) =>
      subscribeSharedWithMeSignals({
        credentials: getCanopyCloudCredentials,
        onSignal,
        log,
      }),
    log,
    onTunnelsChange: (grantId): void => followed?.tunnelsChanged(grantId),
    onViewClosed: (grantId): void => {
      void followed?.close(grantId);
      media.releaseGrant(grantId);
    },
    media,
  });
  // The owner's browser page, followed in a cookie-free partition of the
  // view's own (CAN-10565).
  followed = new LiveShareFollowedBrowsers({
    tunnels: (grantId): ReturnType<LiveShareViewerService['tunnels']> =>
      viewer.tunnels(grantId),
    isOpen: (grantId): boolean => viewer.isOpen(grantId),
    ownerName: (grantId): string => viewer.ownerName(grantId) ?? 'The owner',
    startProxy: async (hostName): Promise<FollowedProxy> => {
      const [{ RemotePreviewProxy }, { previewDestinationDeps }] =
        await Promise.all([
          import('../remote-control/client/web-preview/preview-proxy'),
          import('../remote-control/client/web-preview/destination'),
        ]);
      return RemotePreviewProxy.start({
        hostName,
        destinations: previewDestinationDeps(),
      });
    },
    preparePartition: async (name, proxy): Promise<FollowedPartition> => {
      const { PreviewPartition } =
        await import('../remote-control/client/web-preview/preview-session');
      const partition = await PreviewPartition.prepare(
        name,
        proxy,
        { generation: 1, trusted: [] },
        { name },
      );
      return {
        name: partition.name,
        close: async (): Promise<void> => {
          await partition.close();
          // Nothing a followed page set outlives its view.
          await partition.session.clearStorageData();
          await partition.session.clearCache();
        },
      };
    },
    closeTabs: async (key): Promise<void> => {
      await getBrowserService()?.closeRemotePreview(key);
    },
  });
  setLiveShareFollowedBrowsers(followed);
  instance = { hosting, owner, viewer };
  const ownerService = owner;
  setLiveShareEntryRemovalHandler((params) => {
    void ownerService.endEntry(params);
  });

  getFeatureFlagService().onSnapshotChanged(() => {
    hosting.flagChanged();
    activity?.sync();
    notices?.changed();
  });
  // Only a different account (or signing out) resets the viewer; profile
  // updates of the same account leave open views alone.
  let account = ownerAccountId();
  subscribeCanopyCloudAccountChanges(() => {
    const next = ownerAccountId();
    if (next === account) return;
    account = next;
    viewer.stop();
    if (signedIn()) viewer.start();
    void hosting.refresh();
    // Nothing of the previous account's shares keeps reporting, even when
    // that refresh fails (CAN-10740).
    activity?.sync();
    notices?.changed();
  });
  app.on('browser-window-focus', () => {
    if (signedIn()) viewer.refreshOnFocus();
  });
  const startup = setTimeout(() => {
    if (flagEnabled()) void hosting.refresh();
    if (signedIn()) {
      viewer.start();
      // Ending a share is never gated on the flag.
      void ownerService.retryEndedShares();
    }
  }, STARTUP_DELAY_MS);
  startup.unref?.();
  return instance;
}
