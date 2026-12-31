import { classifyError } from '@canopy/protocol/app-errors/classification';
import type { SecretRequestSettleResponse } from '@canopy/desktop-shared/types';
import {
  noteRelayEgressOrigin,
  type RelayEgressCaller,
} from '../local-only/relay-egress-origin';
import {
  recordRemoteControlTelemetry,
  startRemotePairingTelemetry,
} from '../lib/desktop-telemetry';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow as ElectronBrowserWindow,
  ipcMain,
  type BrowserWindow,
  type BrowserWindowConstructorOptions,
  type IpcMainEvent,
  powerMonitor,
  type WebContents,
} from 'electron';
import { is } from '@electron-toolkit/utils';
import { BRAND } from '@canopy/brand/current';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { getWindowTitleBarOptions } from '../lib/window-title-bar';
import {
  DeviceRelayTokenResponseSchema,
  isDeviceId,
  type DevicePlatform,
  type DeviceRelayTokenRequest,
} from '@canopy/protocol/device-relay';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import type { RemoteSurface } from '@canopy/desktop-shared/remote-control/surfaces';
import { macWindowButtonPosition } from '@canopy/desktop-shared/lib/titlebar-geometry';
import {
  getAppAdvisorRendererToolRequestOriginChatId,
  IPC_CHANNELS,
  REMOTE_UPLOAD_MAX_BYTES,
  REMOTE_UPLOAD_TOO_LARGE_MESSAGE,
  type AppAdvisorWindowCommand,
  type AppAdvisorWindowOpenRequest,
  type RemoteControlForgetDeviceRequest,
  type PairedComputerUpdateAction,
  type RemoteControlHostUpdateAction,
  type RemoteControlUpdateHostRequest,
  type RemoteControlGetStateRequest,
  type RemoteControlInstallIdResult,
  type RemoteControlPairingEvent,
  type RemoteControlRespondToPairingRequest,
  type RemoteControlState,
  type RemotePathPickerResponse,
  type MessagingThisComputerSetupResult,
  type SlackConnectThisComputerResult,
} from '@canopy/desktop-shared/types';
import { setAccountProxyRemoteSignInProvider } from '../account-proxy/remote-sign-in';
import {
  completeRemoteMcpSignIn,
  setMcpRemoteSignInProvider,
} from '../mcp/remote-sign-in';
import {
  getDesktopCanopyRuntime,
  peekDesktopCanopyRuntime,
} from '../canopy-runtime/desktop-runtime-access';
import { createRemoteCoreAccess } from './host/remote-core-access';
import {
  registerCanopyPorts,
  registerCanopyProcesses,
} from '../lib/loopback-listeners';
import {
  recordedLocalAccountProxyPids,
  recordedLocalAccountProxyPorts,
} from '../account-proxy/local-runtime';
import { publishedCoreDaemonPid } from '../canopy-runtime/electron-daemon-access';
import { getFeatureFlagService } from '../feature-flags';
import { webPreviewFlagOn } from './host/web-preview-flag';
import { noteSystemResume } from './host/session-clock';
import type {
  WebPreviewPartition,
  WebPreviewProxy,
} from './client/web-preview/web-previews';
import { RemoteWebPreviewStore } from './remote-web-preview-store';
import {
  notifyRemoteUpdatePolicyChanged,
  setRemoteUpdatePolicy,
} from './remote-update-policy';
import { setInterfaceToolAudienceResolver } from '@canopy/desktop-shared/node/agent/interface-tool-binding';
import {
  requestDeviceRelayToken,
  type CanopyCloudCredentialContext,
  revokeDeviceRelayAccess,
} from '../canopy-cloud/client';
import { openStrictAuthenticatedCloudPage } from '../canopy-cloud/authenticated-cloud-page';
import { saveMessagingChannelListening } from '../lib/messaging-channel-listening';
import { messagingChannelEnabled } from './messaging-channel-enabled';
import { hostedMessagingChannelsAvailable } from '../local-only/hosted-features';
import { isBotTriggersEnabled } from '../bots/bot-triggers-rollout';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
import {
  BOT_TRIGGERS_DESKTOP_SETUP_TARGET,
  isMessagingDesktopSetupTarget,
  type MessagingDesktopSetupTarget,
} from '@canopy/protocol/messaging-channels/desktop-setup';
import { broadcastPreferencesChanged } from '../lib/preferences-broadcast';
import type { ControllerCustomBotPrimary } from './host/controller-bot-identity';
import type { SlackConnectDeps } from './slack-connect';
import type { ThisComputerSetupDeps } from './this-computer-setup';
import { getCanopyCloudBaseUrl } from '../canopy-cloud/config';
import { getInstallId, readDurableInstallId } from '../lib/install-identity';
import { readLegacyPortalOptIn } from './legacy-portal-opt-in';
import { buildRelayTokenRequest } from './relay-token-request';
import {
  redeliverPendingAppAdvisorAskUserRequests,
  setRemoteAppAdvisorWindowHostResolver,
  setRendererToolSurfaceRouter,
} from '../ipc/app-advisor';
import { registerIpcHandler } from '../ipc/register';
import {
  getCanopyCloudCredentials,
  loadCanopyCloudAccount,
  peekCanopyCloudAccount,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from '../lib/canopy-cloud-account-store';
import { setRemoteOpenDialogProvider } from '../lib/dialog-window';
import {
  logMainProcessError,
  logMainProcessInfo,
} from '../lib/main-process-logging';
import { authorizeExternalFileRead } from '../lib/external-file-open';
import { HtmlFileServers } from './host/html-file-servers';
import { openExternalGuarded } from '../lib/open-external';
import { getDataDir } from '../lib/paths';
import { getWakeLockService } from '../power/wake-lock-service';
import {
  APP_ADVISOR_RENDERER_PAGE,
  APP_ADVISOR_RENDERER_SEARCH,
  appAdvisorDevServerUrl,
  MAIN_WINDOW_RENDERER_PAGE,
} from '../lib/renderer-pages';
import { shouldShowUiAutomationWindow } from '../lib/ui-automation-window';
import { readPreferencesFile } from '../lib/preferences-store';
import { getSecretStoragePolicy } from '../lib/secure-storage-policy';
import {
  applySavedUiZoom,
  registerUiZoomWindowButtons,
  uiScaleToZoomFactor,
  uiZoomWebPreferences,
} from '../lib/ui-zoom';
import { validateId } from '../lib/validation';
import {
  getAppWindowBackgroundColor,
  trackAppWindowBackground,
} from '../lib/window-material';
import { sendToAllWindows, sendToWindowDetailed } from '../lib/window-send';
import { sendToWebContents } from '../lib/web-contents-send';
import { getObservabilityService } from '../observability';
import type { RemoteControlDiagnostic } from './diagnostics';
import {
  RemoteAccountProxySignIns,
  accountProxySignInCallbackPorts,
} from './client/account-proxy-sign-in';
import { RemoteMcpSignIns } from './client/mcp-sign-in';
import { markAsDownloaded } from './client/downloaded-files';
import { answerPreviewProxyLogin } from './client/web-preview/preview-session';
import { getBrowserService } from '../browser/browser-service-registry';
import { setRemotePreviewBrowserPort } from '../browser/remote-preview-port';
import {
  getLiveShareFollowedBrowsers,
  liveSharePreviewGrant,
} from '../live-share/followed-browser';
import { linkUrlForLocalOpen, previewUrlForLink } from './client/local-links';
import {
  createOneWindowSessionPolicy,
  followOneWindowSwitch,
  type OneWindowSwitch,
} from './client/one-window-session-policy';
import {
  PairedComputerWindowApi,
  ownWindowCheck,
  type PairedComputerWindowService,
} from './client/paired-computer-window-api';
import { handleLocalProjectFacts } from './client/local-project-facts';
import {
  openExternalIfSafe,
  RemoteMachineWindows,
  type RemoteWindowHost,
} from './client/remote-windows';
import {
  createBridgeWindow,
  resolveRemoteBridgeSender,
  type HostBridge,
} from './host/bridge-window';
import { setRemoteControllerNameResolver } from './host/remote-sender-label';
import { RemoteAppAdvisorSurface } from './host/app-advisor-surface';
import { chatDriver } from './host/chat-drivers';
import { accountProxyRemoteSignInTarget } from './host/account-proxy-sign-in-target';
import { mcpRemoteSignInTarget } from './host/mcp-sign-in-target';
import { createHostFileReader } from './host/file-reads';
import { readStoredStartPages } from './host/stored-start-pages';
import { listRemoteDirectory } from './host/list-directory';
import { createMainWindowPushSource } from './host/main-window-pushes';
import { RemoteUploadStore } from './host/uploads';
import { currentRemoteVersion } from './protocol-version';
import type { LocalRelease } from './client/host-update';
import { getCanopyReleaseFlavor } from '../lib/app-identity';
import { getInternalReleaseIndicatorForDisplay } from '../lib/internal-release-version';
import {
  REMOTE_CONTROL_DEVICE_ID_FILE,
  REMOTE_CONTROL_DEVICE_KEY_FILE,
  REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW,
} from '@canopy/core-runtime/node/vault';
import {
  REMOTE_CONTROL_DEVICE_ID_RECORD,
  RemoteAccessStore,
  WINDOWS_DEVICE_KEY_SEED,
} from './remote-access-store';
import { daemonCredentialRoute } from '../canopy-runtime/daemon-credential-route';
import {
  RemoteControlService,
  type RemoteInventorySyncChange,
  type RemoteLiveShareHosting,
  type RemoteRelay,
  type RemoteRelayFactoryOptions,
} from './remote-control-service';
import {
  REMOTE_FILE_OPEN_MAX_BYTES,
  REMOTE_FILE_OPEN_TOO_LARGE_MESSAGE,
} from './remote-protocol';
import { RelayClient } from './transport/relay-client';
import {
  ensureBotRegistryLoaded,
  orchestratorCustomName,
  remoteBotImageGlyph,
  remoteChatBotIdentity,
  remoteListedCustomBotIds,
} from '../project-discovery/bots/registry';
import { botAvatarCloud } from '../bots/bot-avatar-cloud';

/**
 * Where the cloud stores a Bot's image avatar, for a phone (CAN-10020):
 * the same signed-in-only upload as Slack's line, so signed out or as a
 * guest there is none. Never waits on the upload.
 */
async function remoteBotImageUrl(botId: BotId): Promise<string | undefined> {
  const glyph = remoteBotImageGlyph(botId);
  if (glyph === undefined) return undefined;
  return (await botAvatarCloud().imageUrlFor(glyph)) ?? undefined;
}

/** Who is signed in, as the picture upload keys it; '' when no one is. */
function signInOf(
  entry: Pick<CanopyCloudAccountEntry, 'apiKey' | 'account'> | null,
): string {
  return entry === null
    ? ''
    : `${entry.account?.id ?? ''}\u0000${entry.apiKey}`;
}

/**
 * What may move {@link remoteBotImageUrl}'s answer: a stored upload, a
 * failed one due again, or a sign-in change (signed out: none; another
 * person: their own upload).
 */
function remoteBotImageChanges(listener: () => void): () => void {
  // Only a change of who is signed in, not a refresh of the same sign-in.
  let signedIn = signInOf(peekCanopyCloudAccount());
  const stops = [
    botAvatarCloud().onChange(listener),
    subscribeCanopyCloudAccountChanges((entry) => {
      const next = signInOf(entry);
      if (next === signedIn) return;
      signedIn = next;
      listener();
    }),
  ];
  return (): void => {
    for (const stop of stops) stop();
  };
}

function devicePlatform(): DevicePlatform {
  return hostPlatformOperatingSystem();
}

function deviceName(): string {
  const name = hostname()
    .replace(/\.local$/i, '')
    .trim();
  return (name.length > 0 ? name : 'Computer').slice(0, 120);
}

function isAllowedRendererNavigation(url: string): boolean {
  const devServerUrl = process.env['ELECTRON_RENDERER_URL'];
  if (!is.dev || !devServerUrl) return false;
  try {
    return new URL(url).origin === new URL(devServerUrl).origin;
  } catch {
    return false;
  }
}

async function loadRenderer(
  window: BrowserWindow,
  surface: RemoteSurface,
): Promise<void> {
  // Follows later scale changes like the main window: its traffic lights
  // move with the zoom, and the scale saved now wins over the one the window
  // was built with.
  registerUiZoomWindowButtons(window, macWindowButtonPosition);
  const devServerUrl = process.env['ELECTRON_RENDERER_URL'];
  if (is.dev && devServerUrl) {
    await window.loadURL(
      surface === 'app-advisor'
        ? appAdvisorDevServerUrl(devServerUrl)
        : devServerUrl,
    );
  } else if (surface === 'app-advisor') {
    await window.loadFile(
      join(__dirname, '../renderer', APP_ADVISOR_RENDERER_PAGE),
      { search: APP_ADVISOR_RENDERER_SEARCH },
    );
  } else {
    await window.loadFile(
      join(__dirname, '../renderer', MAIN_WINDOW_RENDERER_PAGE),
    );
  }
  await applySavedUiZoom(
    window,
    async () => (await readPreferencesFile()).uiScale,
  );
}

async function fetchRelayToken(
  deviceId: string,
  caller: RelayEgressCaller = 'relay-client',
): Promise<ReturnType<typeof DeviceRelayTokenResponseSchema.parse>> {
  const response = await requestDeviceRelayToken(
    // `getInstallId` is the value catalog sync stores, cached after a read.
    JSON.stringify(await buildRelayTokenRequest(deviceId, getInstallId)),
  );
  const parsed = DeviceRelayTokenResponseSchema.parse(response);
  // Self-host builds: check the relay's scheme and let the egress guard
  // reach the relay origin this server handed out. A no-op in other builds;
  // a rejected address throws before the token is used.
  noteRelayEgressOrigin(parsed.relayUrl, caller);
  return parsed;
}

/**
 * Mints a live-share viewer token for one grant (CAN-10120): this desktop's
 * device, `liveShare: { grantId }`. The caller checks the minted claims
 * before connecting; a web that predates live share mints an ordinary one.
 */
export async function fetchLiveShareRelayToken(
  deviceId: string,
  grantId: string,
): Promise<ReturnType<typeof DeviceRelayTokenResponseSchema.parse>> {
  const request: DeviceRelayTokenRequest = { deviceId, liveShare: { grantId } };
  const parsed = DeviceRelayTokenResponseSchema.parse(
    await requestDeviceRelayToken(JSON.stringify(request)),
  );
  noteRelayEgressOrigin(parsed.relayUrl, 'relay-client');
  return parsed;
}

/**
 * The signed-in account's stable identity: its server ID, or a digest of the
 * credential for entries saved before accounts had one.
 */
function signedInAccount(): string | null {
  return signedInAccountKeys()[0] ?? null;
}

/**
 * Every key the signed-in account is known by, `signedInAccount` first: its
 * server ID when it has one, and the digest of its credential. One
 * credential belongs to one account, so a key that changes between the two
 * forms with the same credential is still the same account.
 */
function signedInAccountKeys(): string[] {
  const account = peekCanopyCloudAccount();
  if (!account || account.apiKey.length === 0 || isGuestAccount(account)) {
    return [];
  }
  const keyDigest = `key:${createHash('sha256').update(account.apiKey).digest('hex')}`;
  const accountId = account.account?.id.trim();
  return accountId ? [`account:${accountId}`, keyDigest] : [keyDigest];
}

/** Keeps a connection diagnostic in this computer's app events only. */
function recordRemoteControlDiagnostic(
  diagnostic: RemoteControlDiagnostic,
): void {
  getObservabilityService().recordAppDiagnostic({
    version: 1,
    timestamp: new Date().toISOString(),
    ...diagnostic,
  });
}

export interface RemoteControlRuntime {
  service: RemoteControlService;
  resolveRemoteBridgeSender: (sender: { id: number }) => string | null;
  /** Open windows showing a paired computer, oldest first. */
  liveMachineWindows: () => BrowserWindow[];
}

let runtime: RemoteControlRuntime | null = null;
/** This computer's web preview consent (CAN-7712), once initialized. */
let webPreviewConsent: RemoteWebPreviewStore | null = null;

/**
 * On quit: saves a web preview opt-out whose save hasn't landed, so the
 * next launch doesn't read a more permissive value. Bounded; a no-op
 * otherwise.
 */
export function flushRemoteWebPreviewConsent(): Promise<void> {
  return webPreviewConsent?.flush() ?? Promise.resolve();
}

const stateListeners = new Set<(state: RemoteControlState) => void>();
const inventorySyncListeners = new Set<
  (change: RemoteInventorySyncChange) => void
>();
/** Replayed to late listeners, so registration order never loses a state. */
let lastBroadcastState: RemoteControlState | null = null;
let loadedInventorySyncChange: RemoteInventorySyncChange | null = null;

function notifyRemoteControlStateListeners(state: RemoteControlState): void {
  lastBroadcastState = state;
  for (const listener of stateListeners) {
    try {
      listener(state);
    } catch (error) {
      logMainProcessError('Remote control state listener failed', error);
    }
  }
}

function notifyInventorySyncListeners(change: RemoteInventorySyncChange): void {
  if (change.cause === 'loaded') loadedInventorySyncChange = change;
  for (const listener of inventorySyncListeners) {
    try {
      listener(change);
    } catch (error) {
      logMainProcessError(
        'Remote control inventory sync listener failed',
        error,
      );
    }
  }
}

/**
 * Every Remote Control state this computer broadcasts to its windows, for
 * main-process consumers (the inventory sync gate, the mobile-paired
 * campaign latch). A listener registered after a broadcast is called once
 * with the latest state. Returns the unsubscribe.
 */
export function onRemoteControlStateChanged(
  listener: (state: RemoteControlState) => void,
): () => void {
  stateListeners.add(listener);
  if (lastBroadcastState) listener(lastBroadcastState);
  return (): void => {
    stateListeners.delete(listener);
  };
}

/**
 * The inventory sync setting loaded (once, from the first settings read) or
 * changed by the user (CAN-5986). A listener registered after the first
 * read is called once with the `loaded` change.
 */
export function onRemoteInventorySyncSettingChanged(
  listener: (change: RemoteInventorySyncChange) => void,
): () => void {
  inventorySyncListeners.add(listener);
  if (loadedInventorySyncChange) listener(loadedInventorySyncChange);
  return (): void => {
    inventorySyncListeners.delete(listener);
  };
}

/** This computer's relay device ID from its saved key, else null. */
export async function savedRelayDeviceId(): Promise<string | null> {
  return (await runtime?.service.savedDeviceId()) ?? null;
}

export function getRemoteControlRuntime(): RemoteControlRuntime | null {
  return runtime;
}

/**
 * Starts device-to-device remote control and registers its IPC. Safe to call
 * once after the app is ready; idle (no relay connection) until the user
 * turns it on or pairs a computer.
 */
export function initializeRemoteControl(options: {
  /** Live share hosting over the same relay (CAN-10120). */
  liveShare?: RemoteLiveShareHosting;
  getMainWindow: () => BrowserWindow | null;
  /** Shows the main window, recreating it when it was closed. */
  showMainWindow: () => void;
  iconPath: string;
  /** Whether the app has committed to quitting, past any unsaved-changes prompt. */
  isAppQuitting: () => boolean;
  /** Resolves an App Advisor open request into its window's commands. */
  appAdvisorRequestCommands: (
    request: AppAdvisorWindowOpenRequest | undefined,
    send: (command: AppAdvisorWindowCommand) => void,
  ) => Promise<unknown>;
  /**
   * The one-window switch (CAN-7755). While it is on, the main process
   * holds windowless sessions with paired computers for the main window
   * (CAN-7761); off, or absent, that path stays inert.
   */
  oneWindow?: OneWindowSwitch;
}): RemoteControlRuntime {
  if (runtime) return runtime;
  const dataDir = getDataDir();
  const store = new RemoteAccessStore({
    settingsPath: join(dataDir, 'remote-control.json'),
    identityPath: join(dataDir, REMOTE_CONTROL_DEVICE_KEY_FILE),
    secretStorage: getSecretStoragePolicy(),
    deviceIdRecord: {
      enabled: REMOTE_CONTROL_DEVICE_ID_RECORD.enabled,
      path: join(dataDir, REMOTE_CONTROL_DEVICE_ID_FILE),
    },
    // CAN-5865: a key created after the daemon attached is seeded now.
    ...(WINDOWS_DEVICE_KEY_SEED.enabled && {
      onIdentityWritten: (): void =>
        void daemonCredentialRoute.seedFamily(
          REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW.family,
        ),
    }),
  });
  // Its own file, which builds before CAN-7712 never read or rewrite.
  const webPreviewStore = new RemoteWebPreviewStore(
    join(dataDir, 'remote-web-preview.json'),
  );
  webPreviewConsent = webPreviewStore;
  const uploads = new RemoteUploadStore(
    join(dataDir, 'remote-control-uploads'),
  );
  const mainWindowPushes = createMainWindowPushSource(() => {
    // Null while the app window is closed, so its events still reach
    // controllers (see main-window-pushes.ts).
    const mainWindow = options.getMainWindow();
    return mainWindow && !mainWindow.isDestroyed()
      ? mainWindow.webContents
      : null;
  });
  // The scale at startup sizes new windows; loadRenderer applies the current one.
  let uiScale: number | undefined;
  void readPreferencesFile()
    .then((preferences) => {
      uiScale = preferences.uiScale;
    })
    .catch(() => undefined);

  let service: RemoteControlService | null = null;
  const windows = new RemoteMachineWindows({
    preloadPath: join(__dirname, '../preload/index.js'),
    title: (host: RemoteWindowHost, surface: RemoteSurface): string =>
      surface === 'app-advisor'
        ? `${ORCHESTRATOR_LABEL} — ${host.name}`
        : `${host.name} — ${BRAND.displayName}`,
    baseWindowOptions: (): BrowserWindowConstructorOptions => ({
      minWidth: 800,
      minHeight: 500,
      icon: options.iconPath,
      ...getWindowTitleBarOptions({
        titleBarStyle: 'hiddenInset',
        trafficLightPosition: macWindowButtonPosition(
          uiScaleToZoomFactor(uiScale),
        ),
      }),
      autoHideMenuBar: true,
      // Opaque, with no native material: start on the selected theme so first
      // paint and a live resize never show white or a blurred backdrop.
      backgroundColor: getAppWindowBackgroundColor(),
      webPreferences: { spellcheck: true, ...uiZoomWebPreferences(uiScale) },
    }),
    loadRenderer,
    getMainWindow: options.getMainWindow,
    showLocalWindow: options.showMainWindow,
    isAllowedNavigation: isAllowedRendererNavigation,
    onClosed: (deviceId: string): void => service?.releaseMachine(deviceId),
    onAppAdvisorStateChanged: (deviceId, state): void =>
      service?.reportAppAdvisorWindowState(deviceId, state),
    keepHidden: (): boolean => !shouldShowUiAutomationWindow(),
    isQuitting: options.isAppQuitting,
    // Each paired window follows the theme color its own renderer publishes,
    // which is the paired computer's theme, not this computer's.
    onWindowCreated: (window: BrowserWindow): void =>
      trackAppWindowBackground(window),
    openLink: (deviceId: string, url: string): void => {
      void openRemoteWindowLink(service, deviceId, url).catch(
        (error: unknown) =>
          logMainProcessError('A paired computer link did not open', error),
      );
    },
  });

  // Canopy's own processes, which web preview never tunnels to (CAN-7679).
  registerCanopyProcesses(() =>
    app.getAppMetrics().map((metric) => metric.pid),
  );
  registerCanopyProcesses(async (signal) => {
    const timeout = AbortSignal.timeout(2_000);
    const pid = await publishedCoreDaemonPid(
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    return pid === null ? [] : [pid];
  });
  // The account proxy, including one an earlier run left running.
  registerCanopyProcesses(recordedLocalAccountProxyPids);
  registerCanopyPorts(recordedLocalAccountProxyPorts);

  const version = currentRemoteVersion(
    app.getVersion(),
    process.env,
    __CANOPY_E2E__,
  );
  // One policy for the app's life: turning the switch on again reuses it.
  const oneWindowPolicy = createOneWindowSessionPolicy(version);

  service = new RemoteControlService({
    ...(options.liveShare && { liveShare: options.liveShare }),
    recordPairing: startRemotePairingTelemetry,
    recordTelemetry: recordRemoteControlTelemetry,
    store,
    createRelay: (relayOptions: RemoteRelayFactoryOptions): RemoteRelay =>
      new RelayClient({
        fetchToken: relayOptions.fetchToken,
        deviceInfo: relayOptions.deviceInfo,
        features: relayOptions.features,
        onStatusChange: relayOptions.onStatusChange,
        onPeersChange: (): void => relayOptions.onPeersChange(),
        onDiagnostic: relayOptions.onDiagnostic,
      }),
    fetchToken: fetchRelayToken,
    prepareRelayRevocation: ():
      | ((deviceId: string) => Promise<void>)
      | null => {
      const account = peekCanopyCloudAccount();
      if (!account || isGuestAccount(account)) return null;
      const { apiKey } = account;
      return (deviceId: string): Promise<void> =>
        revokeDeviceRelayAccess(apiKey, deviceId);
    },
    signedInAccountKeys,
    wakeLock: getWakeLockService(),
    recordDiagnostic: recordRemoteControlDiagnostic,
    signedInAccount,
    deviceName,
    orchestratorName: {
      read: orchestratorCustomName,
      refresh: ensureBotRegistryLoaded,
    },
    chatBotIdentity: remoteChatBotIdentity,
    botImageUrl: remoteBotImageUrl,
    botImageChanges: remoteBotImageChanges,
    // The same Primary a phone's send into it is admitted to (BOTS-20).
    orchestratorPrimaryChatId: async (): Promise<string | null> => {
      const { readPersonSendPrimaryChatId } =
        await import('../bots/bot-chat-scope');
      return readPersonSendPrimaryChatId(APP_ADVISOR_BOT_ID);
    },
    // The custom Bots a phone lists under Agents (the Bots section's rule
    // and order, `remoteListedCustomBotIds`), with the same Primary a
    // phone's send into each is admitted to. A Bot whose Primary can't be
    // read gets none, which the phone doesn't list, rather than hiding the
    // others.
    customBots: async (): Promise<ControllerCustomBotPrimary[]> => {
      const { readPersonSendPrimaryChatId } =
        await import('../bots/bot-chat-scope');
      return Promise.all(
        remoteListedCustomBotIds().map(async (botId) => ({
          botId,
          primaryChatId: await readPersonSendPrimaryChatId(botId).catch(
            () => null,
          ),
        })),
      );
    },
    platform: devicePlatform(),
    onRemoteUpdatesAllowedChange: notifyRemoteUpdatePolicyChanged,
    webPreview: {
      store: webPreviewStore,
      flag: {
        isEnabled: (): boolean =>
          webPreviewFlagOn(getFeatureFlagService().getSnapshot()),
        onChange: (listener): (() => void) =>
          getFeatureFlagService().onSnapshotChanged(() => listener()),
      },
      // A paired computer's clicks on this computer's HTML files (CAN-8743).
      htmlFiles: {
        servers: new HtmlFileServers({
          now: Date.now,
          maxBytes: REMOTE_FILE_OPEN_MAX_BYTES,
        }),
        authorize: authorizeExternalFileRead,
      },
    },
    // Loaded on first use: nothing previews until a window opens one.
    webPreviewController: {
      startProxy: async (_deviceId, hostName): Promise<WebPreviewProxy> => {
        const [{ RemotePreviewProxy }, { previewDestinationDeps }] =
          await Promise.all([
            import('./client/web-preview/preview-proxy'),
            import('./client/web-preview/destination'),
          ]);
        return RemotePreviewProxy.start({
          hostName,
          destinations: previewDestinationDeps(),
          log: (message, fields) => logMainProcessInfo(message, fields),
        });
      },
      preparePartition: async (
        deviceId,
        proxy,
        trust,
      ): Promise<WebPreviewPartition> => {
        const { PreviewPartition } =
          await import('./client/web-preview/preview-session');
        return PreviewPartition.prepare(deviceId, proxy, trust);
      },
    },
    version,
    release: localRelease(app.getVersion()),
    createBridge: async (
      controllerDeviceId,
      _surface,
      exactWorktreeBaseBranch,
      isAuthorized,
      oneWindow,
      readsSendRefusal,
      holdOwner,
      fullControl,
      controllerKind,
      supportsCodexPersistentEffort,
    ): Promise<HostBridge> => {
      // The first session's projections already know which providers this
      // computer can't run (CAN-6718). Waits only for the pinned-runtime
      // manifests; the rest of the setup facts are read in the background.
      await import('../remote-projection/provider-setup-status')
        .then(({ primeProviderSetupFacts }) => primeProviderSetupFacts())
        .catch(() => undefined);
      return createBridgeWindow({
        controllerDeviceId,
        exactWorktreeBaseBranch,
        preloadPath: join(__dirname, '../preload/remote-bridge.js'),
        isAuthorized,
        oneWindow,
        readsSendRefusal,
        holdOwner,
        fullControl,
        controllerKind,
        supportsCodexPersistentEffort,
      });
    },
    releaseRemoteHolds: async (holdOwner): Promise<void> => {
      const { getChatQueueService } =
        await import('../services/chat-queue-service');
      await getChatQueueService().releaseRemoteHolds(holdOwner);
    },
    createAppAdvisorSurface: (session): RemoteAppAdvisorSurface =>
      new RemoteAppAdvisorSurface({
        controllerDeviceId: session.controllerDeviceId,
        bridgeFor: (surface) => session.bridgeFor(surface),
        bridgeWindow: (surface) => session.bridgeWindow(surface),
        requestWindow: (params) => session.requestAppAdvisorWindow(params),
        sendRequestCommands: options.appAdvisorRequestCommands,
        sendToWindow: (window, channel, payload): void => {
          sendToWindowDetailed(window, channel, payload);
        },
        redeliverQuestions: (surface): void =>
          redeliverPendingAppAdvisorAskUserRequests(
            surface.getAppAdvisorWindow,
            surface,
          ),
      }),
    mainWindowPushes,
    uploads,
    readHostFile: createHostFileReader({
      authorize: authorizeExternalFileRead,
      maxBytes: REMOTE_FILE_OPEN_MAX_BYTES,
    }),
    storedStartPages: readStoredStartPages,
    openedFiles: new RemoteUploadStore(
      join(dataDir, 'remote-control-opened-files'),
      {
        maxBytes: REMOTE_FILE_OPEN_MAX_BYTES,
        tooLargeMessage: REMOTE_FILE_OPEN_TOO_LARGE_MESSAGE,
      },
    ),
    markDownloaded: (path: string): Promise<void> =>
      markAsDownloaded(path, { agentName: BRAND.displayName }),
    openLocalFile: (path: string): Promise<void> =>
      openExternalGuarded(pathToFileURL(path).toString()),
    openPreviewTab: async (deviceId: string, url: string): Promise<void> => {
      const browserService = getBrowserService();
      if (!browserService) throw new Error('The in-app browser is not ready.');
      await browserService.openRemotePreviewTab(deviceId, url);
    },
    core: createRemoteCoreAccess(
      getDesktopCanopyRuntime,
      peekDesktopCanopyRuntime,
    ),
    // A paired person's answer to a RequestSecrets form (U7): the local
    // form's own settlement, loaded on first use.
    secretRequests: {
      submit: async (
        request,
        answeredFrom,
      ): Promise<SecretRequestSettleResponse> => {
        const { submitSecretRequest } =
          await import('../agent-secrets/request-secrets');
        return submitSecretRequest(request, { answeredFrom });
      },
      decline: async (
        requestId,
        answeredFrom,
      ): Promise<SecretRequestSettleResponse> => {
        const { declineSecretRequest } =
          await import('../agent-secrets/request-secrets');
        return declineSecretRequest(requestId, { answeredFrom });
      },
    },
    dispatchHostedChatCommand: async (
      request,
      attribution,
    ): Promise<unknown> => {
      const { dispatchHostedChatCommandOnDesktop } =
        await import('./host/hosted-chat-desktop');
      return dispatchHostedChatCommandOnDesktop(request, attribution);
    },
    hostedOrchestratorReads: {
      readsChat: async (entryId, chatId): Promise<boolean> => {
        const { hostedSlackOrchestratorReads } =
          await import('./host/hosted-chat-desktop');
        return hostedSlackOrchestratorReads.readsChat(entryId, chatId);
      },
      readProject: async (entryId, chatId): Promise<string | null> => {
        const { hostedSlackOrchestratorReads } =
          await import('./host/hosted-chat-desktop');
        return hostedSlackOrchestratorReads.readProject(entryId, chatId);
      },
      turnStatus: async (request): Promise<unknown> => {
        const { hostedSlackOrchestratorReads } =
          await import('./host/hosted-chat-desktop');
        return hostedSlackOrchestratorReads.turnStatus(request);
      },
      // How relevant an untagged Slack post is to this computer's owner
      // (CAN-9803).
      relevance: async (request): Promise<unknown> => {
        const { serveSlackRelevance } =
          await import('../slack-interest/relevance-desktop');
        return serveSlackRelevance(request);
      },
    },
    hostedMessagingReads: (
      channel,
    ): {
      readsChat(entryId: string, chatId: string): Promise<boolean>;
      readProject(entryId: string, chatId: string): Promise<string | null>;
      turnStatus(request: unknown): Promise<unknown>;
    } => ({
      readsChat: async (entryId, chatId): Promise<boolean> => {
        const { hostedMessagingOrchestratorReads } =
          await import('./host/hosted-chat-desktop');
        return hostedMessagingOrchestratorReads(channel).readsChat(
          entryId,
          chatId,
        );
      },
      // A chat recorded in a custom Bot's own entry is read from its home
      // (CAN-10497).
      readProject: async (entryId, chatId): Promise<string | null> => {
        const { hostedMessagingOrchestratorReads } =
          await import('./host/hosted-chat-desktop');
        return hostedMessagingOrchestratorReads(channel).readProject(
          entryId,
          chatId,
        );
      },
      turnStatus: async (request): Promise<unknown> => {
        const { hostedMessagingOrchestratorReads } =
          await import('./host/hosted-chat-desktop');
        return hostedMessagingOrchestratorReads(channel).turnStatus(request);
      },
    }),
    serveWorkflowWebhookCall: async (channel, request): Promise<unknown> => {
      const { serveDesktopWorkflowWebhookCall } =
        await import('../workflow-webhooks/desktop-workflow-webhooks');
      return serveDesktopWorkflowWebhookCall(channel, request);
    },
    serveBotTriggerDelivery: async (request): Promise<unknown> => {
      const { serveBotTriggerDeliverCall } =
        await import('../bots/bot-trigger-inbox');
      return serveBotTriggerDeliverCall(request);
    },
    completeAccountProxySignIn: async (
      controllerDeviceId,
      callback,
    ): Promise<void> => {
      const { completeRemoteAccountProxySignIn } =
        await import('../account-proxy/service');
      await completeRemoteAccountProxySignIn(controllerDeviceId, callback);
    },
    createAccountProxySignIns: ({ forward }): RemoteAccountProxySignIns =>
      new RemoteAccountProxySignIns({
        openExternal: openExternalGuarded,
        forward,
        ports: accountProxySignInCallbackPorts(),
      }),
    completeMcpSignIn: completeRemoteMcpSignIn,
    createMcpSignIns: ({ forward }): RemoteMcpSignIns =>
      new RemoteMcpSignIns({
        openExternal: openExternalGuarded,
        forward,
        proxyPort: async (): Promise<number | null> => {
          const { getMcpHttpProxyService } =
            await import('../mcp/http-proxy-service');
          return getMcpHttpProxyService().getPort();
        },
      }),
    windows,
    broadcastState: (state: RemoteControlState): void => {
      sendToAllWindows(IPC_CHANNELS.remoteControlStateChanged, state);
      notifyRemoteControlStateListeners(state);
    },
    onInventorySyncSettingChanged: notifyInventorySyncListeners,
    broadcastPairingEvent: (event: RemoteControlPairingEvent): void =>
      sendToAllWindows(IPC_CHANNELS.remoteControlPairingEvent, event),
    readLegacyPortalOptIn,
    webOrigin: (): string => new URL(getCanopyCloudBaseUrl()).origin,
    log: (message: string, context?: unknown): void =>
      logMainProcessInfo(message, context),
  });
  const activeService = service;
  // A paired computer's preview tabs (CAN-8762) live in its window and close
  // with its preview.
  // A live share's followed pages (CAN-10565) share the preview scope under
  // their own keys: this computer's main window hosts them, and their
  // partitions trust no extra certificate.
  setRemotePreviewBrowserPort({
    partition: (deviceId) => {
      const grantId = liveSharePreviewGrant(deviceId);
      if (grantId === null) return activeService.openWebPreview(deviceId);
      const followed = getLiveShareFollowedBrowsers();
      return followed
        ? followed.partition(grantId)
        : Promise.reject(new Error('Live share is not available.'));
    },
    hostWindow: (deviceId) =>
      liveSharePreviewGrant(deviceId) === null
        ? windows.windowFor(deviceId)
        : options.getMainWindow(),
    remoteSender: (sender) => windows.previewSender(sender),
    answerProxyLogin: answerPreviewProxyLogin,
    session: (deviceId) =>
      liveSharePreviewGrant(deviceId) === null
        ? activeService.webPreviewSession(deviceId)
        : null,
    trustCertificate: (deviceId, key, session) =>
      liveSharePreviewGrant(deviceId) === null
        ? activeService.trustWebPreviewCertificate(deviceId, key, session)
        : Promise.resolve('unavailable'),
  });
  // A prompt can't be answered into a session gap (CAN-8745).
  activeService.onWebPreviewSessionLost((deviceId) => {
    getBrowserService()?.endRemotePreviewCertificatePrompts(deviceId);
  });
  activeService.onWebPreviewClosed((deviceId) => {
    void getBrowserService()
      ?.closeRemotePreview(deviceId)
      .catch((error: unknown) =>
        logMainProcessError('Preview tabs could not close', error),
      );
  });
  if (options.oneWindow)
    followOneWindowSwitch(activeService, options.oneWindow, oneWindowPolicy);

  const logReconcileError = (error: unknown): void => {
    logMainProcessError('Remote control could not update', error);
  };
  powerMonitor.on('resume', () => {
    noteSystemResume();
    activeService.handleSystemResume();
  });
  // Windows close as the app quits, which closes their sessions; the ones
  // the main process holds without a window close here.
  app.once('will-quit', () => {
    activeService.closeWindowlessConnections();
  });
  subscribeCanopyCloudAccountChanges(() => {
    void activeService.reconcile().catch(logReconcileError);
  });

  setRemoteOpenDialogProvider((sender: WebContents, dialogOptions) => {
    if (!resolveRemoteBridgeSender(sender)) return null;
    // The session that owns this bridge, not just one of its controller's.
    const session = activeService.hostSessionForBridge(sender);
    if (!session) return Promise.resolve({ canceled: true, filePaths: [] });
    return session
      .showOpenDialog({
        title: dialogOptions.title,
        properties: dialogOptions.properties ?? [],
      })
      .catch(() => ({ canceled: true, filePaths: [] }));
  });

  // A controller's App Advisor window answers its own window calls, and a
  // chat driven from a controller runs its renderer tools there.
  setRemoteAppAdvisorWindowHostResolver((sender: WebContents) =>
    resolveRemoteBridgeSender(sender)
      ? activeService.appAdvisorSurfaceForBridge(sender)
      : null,
  );
  setRendererToolSurfaceRouter((request) => {
    const chatId = getAppAdvisorRendererToolRequestOriginChatId(request);
    const controllerDeviceId = chatId ? chatDriver(chatId) : null;
    return controllerDeviceId
      ? activeService.appAdvisorSurfaceForController(controllerDeviceId)
      : null;
  });
  setRemoteControllerNameResolver((deviceId) =>
    activeService.controllerName(deviceId),
  );
  setRemoteUpdatePolicy({
    allowed: () => activeService.remoteUpdatesAllowed(),
    nameOf: (principalId) =>
      principalId.startsWith('remote-device:')
        ? activeService.controllerName(
            principalId.slice('remote-device:'.length),
          )
        : null,
  });
  // CAN-5823: a chat driven from a connected controller is served only by
  // that controller's window leases; otherwise by this computer's own.
  setInterfaceToolAudienceResolver((chatId) => {
    const controllerDeviceId = chatDriver(chatId);
    return controllerDeviceId &&
      activeService.hostSessionForController(controllerDeviceId)
      ? controllerDeviceId
      : null;
  });
  setAccountProxyRemoteSignInProvider((sender) => {
    const controllerDeviceId = resolveRemoteBridgeSender(sender);
    if (!controllerDeviceId) return null;
    return accountProxyRemoteSignInTarget({
      controllerDeviceId,
      session: activeService.hostSessionForBridge(sender),
      outdatedControllerMessage: `Update ${BRAND.displayName} on this computer to add accounts from here, or add the account on ${deviceName()}.`,
    });
  });

  setMcpRemoteSignInProvider((sender, startId) => {
    const controllerDeviceId = resolveRemoteBridgeSender(sender);
    if (!controllerDeviceId) return null;
    return mcpRemoteSignInTarget({
      controllerDeviceId,
      session: activeService.hostSessionForBridge(sender),
      startId,
    });
  });

  registerRemoteControlIpc(activeService, windows);
  registerPairedComputerIpc(activeService, windows, options.oneWindow);

  void activeService.initialize().catch((error: unknown) => {
    logMainProcessError('Remote control failed to start', error);
  });

  runtime = {
    service: activeService,
    resolveRemoteBridgeSender,
    liveMachineWindows: (): BrowserWindow[] => windows.liveWindows(),
  };
  return runtime;
}

function bindProjectFactsSenderLifetime(sender: WebContents): {
  readonly signal: AbortSignal;
  readonly dispose: () => void;
} {
  const controller = new AbortController();
  if (sender.isDestroyed()) {
    controller.abort(new Error('Requesting window closed.'));
    return { signal: controller.signal, dispose: (): void => undefined };
  }
  const onGone = (): void => {
    controller.abort(new Error('Requesting window closed or navigated.'));
  };
  sender.once('destroyed', onGone);
  sender.once('render-process-gone', onGone);
  sender.once('did-navigate', onGone);
  return {
    signal: controller.signal,
    dispose: (): void => {
      sender.removeListener('destroyed', onGone);
      sender.removeListener('render-process-gone', onGone);
      sender.removeListener('did-navigate', onGone);
    },
  };
}

/**
 * The main window's per-computer API (CAN-7761). Only this computer's own
 * windows may use it: a bridge window (a paired computer acting here) and a
 * window showing another computer are refused, so no paired computer reaches
 * a third one through this one.
 */
export function registerPairedComputerIpc(
  service: PairedComputerWindowService,
  windows: Pick<RemoteMachineWindows, 'surfaceForSender'>,
  oneWindow: Pick<OneWindowSwitch, 'isEnabled'> | undefined,
): void {
  const isOwnWindow = ownWindowCheck<WebContents>({
    bridgeController: resolveRemoteBridgeSender,
    showsAnotherComputer: (sender): boolean =>
      windows.surfaceForSender(sender) !== null,
    isAppWindow: (sender): boolean =>
      ElectronBrowserWindow.fromWebContents(sender) !== null,
  });
  const api = new PairedComputerWindowApi<WebContents>({
    service,
    isOwnWindow,
    deliver: (sender, event): void =>
      sendToWebContents(sender, IPC_CHANNELS.remoteControlComputerEvent, event),
    onRendererReset: (sender, listener): void => {
      sender.once('destroyed', listener);
      sender.on('render-process-gone', listener);
      // A reload or new page in the window's top frame.
      sender.on('did-navigate', listener);
    },
  });
  registerIpcHandler(
    IPC_CHANNELS.remoteControlComputerHold,
    (event, deviceId: unknown, joinOnly: unknown) =>
      api.hold(event.sender, deviceId, joinOnly),
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlComputerRelease,
    (event, holdId: unknown) => api.release(event.sender, holdId),
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlComputerInvoke,
    (event, deviceId: unknown, channel: unknown, args: unknown) =>
      api.invoke(event.sender, deviceId, channel, args),
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlComputerState,
    (event, deviceId: unknown) => api.state(event.sender, deviceId),
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlComputerUpdate,
    (event, deviceId: unknown, action: unknown) =>
      api.update(
        event.sender,
        deviceId,
        parsePairedComputerUpdateAction(action),
      ),
  );
  // This computer's own project facts (CAN-7766), for the same windows and
  // only while the switch is on: nothing reads them for anyone else.
  const projectFactsGate = {
    isOwnWindow,
    isOneWindowEnabled: (): boolean => oneWindow?.isEnabled() === true,
  };
  registerIpcHandler(
    IPC_CHANNELS.remoteControlComputerProjectFacts,
    async (event, projectIds: unknown) => {
      const lifetime = bindProjectFactsSenderLifetime(event.sender);
      try {
        return await handleLocalProjectFacts(
          projectFactsGate,
          event.sender,
          projectIds,
          lifetime.signal,
        );
      } finally {
        lifetime.dispose();
      }
    },
  );
  ipcMain.removeAllListeners(IPC_CHANNELS.remoteControlComputerSend);
  ipcMain.on(
    IPC_CHANNELS.remoteControlComputerSend,
    (event: IpcMainEvent, deviceId: unknown, channel: unknown, args: unknown) =>
      api.send(event.sender, deviceId, channel, args),
  );
}

function remoteDeviceForSender(
  windows: RemoteMachineWindows,
  sender: WebContents,
): string {
  const deviceId = windows.deviceIdForSender(sender);
  if (!deviceId) {
    throw new Error('This window is not showing another computer.');
  }
  return deviceId;
}

function parseDeviceId(value: unknown): string {
  if (typeof value !== 'string' || !isDeviceId(value)) {
    throw new Error('Invalid device ID.');
  }
  return value;
}

function parseString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw classifyError(
      new Error(`${label} must be a non-empty string.`),
      'input.not_accepted',
    );
  }
  return value;
}

function parseArgs(value: unknown): unknown[] {
  if (!Array.isArray(value))
    throw classifyError(
      new Error('Arguments must be an array.'),
      'input.not_accepted',
    );
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const HOST_UPDATE_ACTIONS: readonly RemoteControlHostUpdateAction[] = [
  'update',
  'restart-now',
  'cancel',
];

function isHostUpdateAction(
  value: unknown,
): value is RemoteControlHostUpdateAction {
  return HOST_UPDATE_ACTIONS.some((action) => action === value);
}

function parsePairedComputerUpdateAction(
  value: unknown,
): PairedComputerUpdateAction {
  if (value !== 'reconnect' && !isHostUpdateAction(value)) {
    throw classifyError(
      new Error('Invalid update request.'),
      'input.not_accepted',
    );
  }
  return value;
}

function parseUpdateHostRequest(
  request: unknown,
): RemoteControlUpdateHostRequest {
  if (!isRecord(request) || !isHostUpdateAction(request.action)) {
    throw classifyError(
      new Error('Invalid update request.'),
      'input.not_accepted',
    );
  }
  return {
    deviceId: parseDeviceId(request.deviceId),
    action: request.action,
  };
}

/** This computer's release, as the update notice names it. */
function localRelease(version: string): LocalRelease {
  const flavor = getCanopyReleaseFlavor();
  return {
    flavor,
    displayVersion:
      flavor === 'internal'
        ? getInternalReleaseIndicatorForDisplay(version)
        : version,
  };
}

/**
 * Whether this computer may be set up for a target: a messaging channel's
 * own rule, or for Bot triggers (CAN-10271) their release flag where the
 * hosted service is available. `messagingChannelEnabled` stays closed to
 * Bot triggers, which serves no messaging channel.
 */
function desktopSetupTargetEnabled(
  target: MessagingDesktopSetupTarget,
): boolean {
  return target === BOT_TRIGGERS_DESKTOP_SETUP_TARGET
    ? isBotTriggersEnabled() && hostedMessagingChannelsAvailable()
    : messagingChannelEnabled(target);
}

/**
 * The messaging setup's main-process wiring over this computer's service,
 * shared by every channel (Connect Slack, Telegram, the webhook).
 */
function thisComputerSetupDeps(
  service: RemoteControlService,
): ThisComputerSetupDeps {
  return {
    channelEnabled: desktopSetupTargetEnabled,
    signedInCredentials:
      async (): Promise<CanopyCloudCredentialContext | null> => {
        const snapshot = await loadCanopyCloudAccount();
        if (
          !snapshot?.account?.id ||
          isGuestAccount(snapshot) ||
          snapshot.apiKey.trim().length === 0
        ) {
          return null;
        }
        const credentials = await getCanopyCloudCredentials().catch(() => null);
        return credentials?.account?.id === snapshot.account.id &&
          credentials.apiKey === snapshot.apiKey
          ? credentials
          : null;
      },
    relayDeviceId: (): Promise<string> => service.thisRelayDeviceId(),
    installId: getInstallId,
    rememberRelayInstall: async (deviceId: string): Promise<void> => {
      await fetchRelayToken(deviceId, 'install');
    },
    postJson: async (path, body, options): Promise<unknown> => {
      const { postCanopyCloudJson } = await import('./this-computer-setup');
      return postCanopyCloudJson(path, body, options);
    },
    armExpectedPairing: (controllerDeviceId: string) =>
      service.armExpectedPairing(controllerDeviceId),
    hasHostedController: (): boolean => service.hasHostedController(),
    enableChannelListening: async (
      channel: MessagingChannelId,
    ): Promise<void> => {
      // The per-channel map, with Slack's old key for Slack (CAN-9004).
      await saveMessagingChannelListening({ channel, listening: true });
      broadcastPreferencesChanged();
    },
    setAllowIncoming: (allow: true): Promise<RemoteControlState> =>
      service.setAllowIncoming(allow),
    waitUntilAcceptingRemoteControl: (timeoutMs, signal): Promise<boolean> =>
      service.waitUntilAcceptingRemoteControl(timeoutMs, signal),
    log: (message: string, context?: unknown): void =>
      logMainProcessInfo(message, context),
  };
}

/** Connect Slack's wiring: the shared setup's, and the signed-in browser. */
function slackConnectDeps(service: RemoteControlService): SlackConnectDeps {
  return {
    ...thisComputerSetupDeps(service),
    openStrictCloudPage: openStrictAuthenticatedCloudPage,
  };
}

export function registerRemoteControlIpc(
  service: RemoteControlService,
  windows: RemoteMachineWindows,
): void {
  registerIpcHandler(
    IPC_CHANNELS.remoteControlGetState,
    (_event, request?: RemoteControlGetStateRequest) =>
      service.getState({ discover: request?.discover === true }),
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlOpenMachine,
    (_event, deviceId: unknown) =>
      service.openMachine(deviceId === null ? null : parseDeviceId(deviceId)),
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlSetAllowIncoming,
    (_event, allow: unknown) => {
      if (typeof allow !== 'boolean') throw new Error('Expected a boolean.');
      return service.setAllowIncoming(allow);
    },
  );
  registerIpcHandler(IPC_CHANNELS.remoteControlOpenPairingWindow, () =>
    service.openPairingWindow(),
  );
  registerIpcHandler(IPC_CHANNELS.remoteControlClosePairingWindow, () =>
    service.closePairingWindow(),
  );
  // Tunneled: a controller reads it through its bridge after authorization.
  registerIpcHandler(
    IPC_CHANNELS.remoteControlInstallId,
    async (): Promise<RemoteControlInstallIdResult> => ({
      installId: await readDurableInstallId(),
    }),
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlStartPairing,
    (_event, deviceId: unknown) =>
      service.startPairing(parseDeviceId(deviceId)),
  );
  registerIpcHandler(IPC_CHANNELS.remoteControlCancelPairing, () =>
    service.cancelPairing(),
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlUpdateHost,
    (_event, request: unknown) =>
      service.updateHost(parseUpdateHostRequest(request)),
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlSetInventorySyncEnabled,
    (_event, enabled: unknown) => {
      if (typeof enabled !== 'boolean') throw new Error('Expected a boolean.');
      return service.setInventorySyncEnabled(enabled);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlSetAllowRemoteUpdates,
    (_event, allow: unknown) => {
      if (typeof allow !== 'boolean') throw new Error('Expected a boolean.');
      return service.setAllowRemoteUpdates(allow);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlSetAllowWebPreview,
    (_event, allow: unknown) => {
      if (typeof allow !== 'boolean') throw new Error('Expected a boolean.');
      return service.setAllowWebPreview(allow);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlRespondToPairing,
    (_event, request: RemoteControlRespondToPairingRequest) => {
      if (!isRecord(request) || typeof request.approve !== 'boolean') {
        throw new Error('Invalid pairing response.');
      }
      validateId(request.pairingId, 'pairingId');
      return service.respondToPairing(request);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlForgetDevice,
    (_event, request: RemoteControlForgetDeviceRequest) => {
      if (
        !isRecord(request) ||
        (request.role !== 'host' && request.role !== 'controller')
      ) {
        throw new Error('Invalid device.');
      }
      return service.forgetDevice({
        deviceId: parseDeviceId(request.deviceId),
        role: request.role,
      });
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlDisconnectController,
    (_event, deviceId: unknown) =>
      service.disconnectController(parseDeviceId(deviceId)),
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlInvoke,
    (event, channel: unknown, args: unknown): Promise<unknown> => {
      const target = windows.surfaceForSender(event.sender);
      if (!target) {
        throw classifyError(
          new Error('This window is not showing another computer.'),
          'external.state_changed',
        );
      }
      const { deviceId, surface } = target;
      const name = parseString(channel, 'Channel');
      const parsedArgs = parseArgs(args);
      if (
        surface === 'app-advisor' &&
        name === IPC_CHANNELS.appAdvisorWindowRendererReady
      ) {
        windows.markAppAdvisorReady(deviceId);
      }
      const linkUrl = linkUrlForLocalOpen(name, parsedArgs);
      if (linkUrl !== null) {
        // The in-app browser lives on the other computer's screen, so links
        // clicked in its window open here: its localhost in its preview dock
        // when it offers web preview, anything else in this computer's
        // default browser.
        return openRemoteWindowLink(service, deviceId, linkUrl);
      }
      return service.invoke(deviceId, name, parsedArgs, surface);
    },
  );
  ipcMain.removeAllListeners(IPC_CHANNELS.remoteControlSend);
  ipcMain.on(
    IPC_CHANNELS.remoteControlSend,
    (event: IpcMainEvent, channel: unknown, args: unknown) => {
      const target = windows.surfaceForSender(event.sender);
      if (!target || typeof channel !== 'string' || !Array.isArray(args)) {
        return;
      }
      service.post(target.deviceId, channel, args, target.surface);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlUpload,
    (event, request: unknown): Promise<string> => {
      if (
        !isRecord(request) ||
        typeof request.fileName !== 'string' ||
        !(request.bytes instanceof Uint8Array)
      ) {
        throw new Error('Invalid upload.');
      }
      if (request.bytes.byteLength > REMOTE_UPLOAD_MAX_BYTES) {
        throw new Error(REMOTE_UPLOAD_TOO_LARGE_MESSAGE);
      }
      return service.upload(
        remoteDeviceForSender(windows, event.sender),
        request.fileName,
        request.bytes,
      );
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlPathPickerResolve,
    (event, response: RemotePathPickerResponse) => {
      if (
        !isRecord(response) ||
        typeof response.requestId !== 'string' ||
        (response.path !== null && typeof response.path !== 'string')
      ) {
        throw new Error('Invalid picker response.');
      }
      validateId(response.requestId, 'requestId');
      windows.resolvePicker(event.sender, response);
    },
  );
  // Connect Slack on this computer (CAN-7606). Loaded on first use.
  registerIpcHandler(
    IPC_CHANNELS.slackConnectThisComputer,
    async (): Promise<SlackConnectThisComputerResult> => {
      const { connectSlackThisComputer } = await import('./slack-connect');
      return connectSlackThisComputer(slackConnectDeps(service));
    },
  );
  // Set this computer up for a messaging channel, as Connect Slack does,
  // before the channel's own step. Loaded on first use.
  registerIpcHandler(
    IPC_CHANNELS.messagingPrepareThisComputer,
    async (
      _event,
      channel: unknown,
    ): Promise<MessagingThisComputerSetupResult> => {
      if (!isMessagingDesktopSetupTarget(channel)) {
        throw new Error('Expected a messaging channel or Bot triggers.');
      }
      const { prepareThisComputerForChannel } =
        await import('./this-computer-setup');
      return prepareThisComputerForChannel(
        channel,
        thisComputerSetupDeps(service),
      );
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.remoteControlListDirectory,
    (event, request: unknown) => {
      // Only for a remote window's folder picker, tunneled to this computer.
      if (resolveRemoteBridgeSender(event.sender) === null) {
        throw new Error('Directory listing is only for remote control.');
      }
      return listRemoteDirectory(request);
    },
  );
}

/**
 * Opens a link a paired computer's window asked for (CAN-8744). Its
 * localhost opens in its preview dock while it offers web preview; every
 * other URL, and every link while it doesn't, opens in this computer's
 * default browser as before.
 */
async function openRemoteWindowLink(
  service: RemoteControlService | null,
  deviceId: string,
  url: string,
): Promise<void> {
  const previewUrl = previewUrlForLink(url);
  const browserService = getBrowserService();
  if (
    previewUrl !== null &&
    browserService &&
    service?.webPreviewAvailable(deviceId) === true
  ) {
    try {
      await browserService.openRemotePreviewTab(deviceId, previewUrl);
      return;
    } catch (error) {
      // A tab that can't be made falls back to this computer's browser.
      logMainProcessError('A preview tab could not open', error);
    }
  }
  openExternalIfSafe(url);
}
