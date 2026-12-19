import { app, type BrowserWindow } from 'electron';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { LiveShareViewerEvent } from '@canopy/protocol/live-share';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { getFeatureFlagService } from '../feature-flags';
import { showOsNotification } from '../ipc/os-notifications';
import {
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
import {
  LiveShareViewerService,
  type LiveShareViewerServiceOptions,
} from './viewer-service';
import { LIVE_SHARE_WEB_CORE } from './web-core-calls';

/*
 * Live share on this desktop (CAN-10120): the host side Remote Control's
 * relay carries, the owner's Share dialog and the viewer's "Shared with
 * you". Nothing runs at startup beyond a deferred list read, so launch cost
 * is unchanged for people who don't use it.
 */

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

/** Composes live share; call before Remote Control so its relay can carry it. */
export function initializeLiveShare(options: {
  getMainWindow: () => BrowserWindow | null;
}): LiveShare {
  if (instance) return instance;
  let owner: LiveShareOwnerService | null = null;
  const hosting = new LiveShareHosting({
    flagEnabled,
    ownerAccountId,
    reconcileRelay: (): void => {
      void getRemoteControlRuntime()?.service.reconcile();
    },
    onPresenceChange: (): void => {
      const event: LiveShareViewerEvent = { type: 'ownerPresenceChanged' };
      sendToAllWindows(IPC_CHANNELS.liveShareEvent, event);
    },
    // Web deletes ended shares still owe are retried with each refresh.
    onRefreshed: (): void => {
      if (owner && signedIn()) void owner.retryEndedSharesAfterRefresh();
    },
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
      // name as the web core returns it.
      showOsNotification(
        {
          id: `live-share:${share.grantId}`,
          title: `${share.owner.name} shared ${share.kind === 'worktree' ? 'a worktree' : 'a Cowork entry'} with you`,
          body: share.title,
        },
        options.getMainWindow,
      );
    },
    signedIn,
    log,
  });
  instance = { hosting, owner, viewer };
  const ownerService = owner;
  setLiveShareEntryRemovalHandler((params) => {
    void ownerService.endEntry(params);
  });

  getFeatureFlagService().onSnapshotChanged(() => hosting.flagChanged());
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
