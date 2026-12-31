import { app, BrowserWindow } from 'electron';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { LiveShareHostScope } from '@canopy/protocol/canopy-core';
import type {
  LiveShareOwnerPerson,
  LiveShareViewerEvent,
} from '@canopy/protocol/live-share';
import type { LiveShareHelloPerson } from '@canopy/protocol/remote-control';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { CanopyClientError } from '@canopy/core-client';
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
import { sendToAllWindows, sendToWindow } from '../lib/window-send';
import {
  fetchLiveShareRelayToken,
  getRemoteControlRuntime,
} from '../remote-control/electron-remote-control';
import { RelayClient } from '../remote-control/transport/relay-client';
import { setLiveShareEntryRemovalHandler } from './entry-removal';
import { LiveShareHosting } from './hosting';
import { LiveShareOwnerService } from './owner-service';
import {
  LIVE_SHARE_OWNER_ACTIVITY_READER,
  LiveShareOwnerActivity,
} from './owner-activity';
import {
  LiveSharePresenceNotices,
  sendPresenceNoticeToOneWindow,
} from './presence-notices';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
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

async function liveShareEntryName(
  scope: LiveShareHostScope,
): Promise<string | undefined> {
  if (scope.kind === 'coworkEntry')
    return (await readProjectIndexSnapshot(scope.projectId)).entry?.name;
  const worktree = await readProjectWorktree(scope.projectId, scope.entryId);
  return worktree?.displayName || undefined;
}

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

function ownerAccountId(): string | null {
  return signedIn() ? (peekCanopyCloudAccountId() ?? null) : null;
}

function log(message: string, details?: unknown): void {
  logMainProcessWarn(`[live-share] ${message}`, details);
}

export interface LiveShare {
  readonly hosting: LiveShareHosting;
  readonly owner: LiveShareOwnerService;
  readonly viewer: LiveShareViewerService;
}

let instance: LiveShare | null = null;
let stopInstance: (() => void) | null = null;

export function getLiveShare(): LiveShare | null {
  return instance;
}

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
    onRefreshed: (): void => {
      if (owner && signedIn()) void owner.retryEndedSharesAfterRefresh();
      activity?.sync();
      notices?.changed();
    },
    onViewerSeen: (): void => {
      if (owner) void owner.sweepSoon();
    },
    entryName: liveShareEntryName,
    entryRoots: liveShareEntryRoots,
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
  notices = new LiveSharePresenceNotices({
    shares: (): ReturnType<LiveShareHosting['hostedShares']> =>
      hosting.hostedShares(),
    viewingNow: (shareId): readonly string[] => hosting.viewingNow(shareId),
    people: async (share): Promise<readonly LiveShareOwnerPerson[]> => {
      const result = await ownerForNotices.viewing(share);
      return result.ok ? result.state.people : [];
    },
    emit: (notice): void =>
      sendPresenceNoticeToOneWindow(
        options.getMainWindow(),
        BrowserWindow.getFocusedWindow(),
        (window) => sendToWindow(window, IPC_CHANNELS.liveShareEvent, notice),
      ),
    log,
  });
  activity = new LiveShareOwnerActivity({
    shares: (): ReturnType<LiveShareHosting['hostedShares']> =>
      hosting.hostedShares(),
    watch: async (entry, onItem, onEnd): Promise<() => void> => {
      let closed = false;
      const handle = await getDesktopCanopyRuntime().openStream(
        'core.chat.events',
        { scope: { projectId: entry.projectId, worktreeId: entry.entryId } },
        {
          caller: LIVE_SHARE_OWNER_ACTIVITY_READER,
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
    unsupported: (error): boolean =>
      error instanceof CanopyClientError &&
      error.payload.kind === 'capability_unavailable',
    log,
  });
  let followed: LiveShareFollowedBrowsers | null = null;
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
    signals: (onSignal): (() => void) =>
      subscribeSharedWithMeSignals({
        credentials: getCanopyCloudCredentials,
        onSignal: (): void => {
          onSignal();
          void owner?.syncAudiences();
        },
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

  let enabled = flagEnabled();
  const stopFlagListener = getFeatureFlagService().onSnapshotChanged(() => {
    hosting.flagChanged();
    const next = flagEnabled();
    if (next !== enabled) activity?.retryUnsupported();
    enabled = next;
    activity?.sync();
    notices?.changed();
  });
  let account = ownerAccountId();
  const stopAccountListener = subscribeCanopyCloudAccountChanges(() => {
    const next = ownerAccountId();
    if (next === account) return;
    account = next;
    viewer.stop();
    if (signedIn()) viewer.start();
    void hosting.refresh();
    activity?.retryUnsupported();
    activity?.sync();
    notices?.changed();
  });
  const onWindowFocus = (): void => {
    if (signedIn()) viewer.refreshOnFocus();
  };
  app.on('browser-window-focus', onWindowFocus);
  const startup = setTimeout(() => {
    if (flagEnabled())
      void hosting.refresh().then(() => {
        if (signedIn()) void ownerService.syncAudiences();
      });
    if (signedIn()) {
      viewer.start();
      void ownerService.retryEndedShares();
    }
  }, STARTUP_DELAY_MS);
  startup.unref?.();
  const ownedActivity = activity;
  const ownedNotices = notices;
  stopInstance = (): void => {
    clearTimeout(startup);
    stopFlagListener();
    stopAccountListener();
    app.off('browser-window-focus', onWindowFocus);
    ownedActivity.stop();
    ownedNotices.stop();
  };
  return instance;
}

export function stopLiveShare(): void {
  stopInstance?.();
  stopInstance = null;
}
