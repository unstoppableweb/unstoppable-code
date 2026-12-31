import { classifyError } from '@canopy/protocol/app-errors/classification';
import type { LegacyPortalOptInRead } from './legacy-portal-opt-in';
import type {
  PairingTelemetryAttempt,
  PairingTelemetryRecorder,
  PairingTelemetryOutcome,
  RemoteControlPairingFailureReason,
  RemoteControlSessionEndReason,
  RemoteControlTelemetryEvent,
  RemoteControlTelemetryRecorder,
} from '@canopy/desktop-instrumentation/pairing';
import { beginPairingTelemetry } from '../lib/pairing-telemetry';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol/ui-labels';
import { randomBytes, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  DEVICE_RELAY_FEATURE_DEVICE_KIND,
  DEVICE_RELAY_FEATURE_LIVE_SHARE,
  deviceKindOrDefault,
  type DeviceKind,
  type DevicePlatform,
  type DeviceRelayDeviceInfo,
  type DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import {
  wakeLockHolder,
  wakeLockHolderKey,
} from '@canopy/core-runtime/power/wake-lock-policy';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  isHostedMessagingFirstPartyClient,
  type HostedFirstPartyClient,
  type HostedMessagingFirstPartyClient,
} from '@canopy/protocol/remote-control';
import type {
  PairedComputerState,
  PairedComputerUpdateAction,
  RemoteControlForgetDeviceRequest,
  RemoteControlOpenPairingWindowResult,
  RemoteControlPairingEvent,
  RemoteControlPairingRequestOutcome,
  RemoteControlPairingWindowCloseReason,
  RemoteControlRespondToPairingRequest,
  RemoteControlInventoryDeleteStatus,
  RemoteControlSetComputerNameResult,
  RemoteControlState,
  RemoteControlUpdateHostRequest,
  RemoteIncomingPairing,
  RemoteOutgoingPairing,
} from '@canopy/desktop-shared/types';
import {
  RemoteHostConnection,
  type PinnedHostSession,
} from './client/host-connection';
import type { HostUpdateAllowed, LocalRelease } from './client/host-update';
import {
  assertSafeToOpen,
  copyRemoteFile,
  parseFileOpenTarget,
  remoteImageForLocalOpen,
} from './client/remote-file-opens';
import {
  PairedComputerConnections,
  type PairedComputerHold,
  type PairedComputerListener,
  type WindowlessSessionPolicy,
} from './client/paired-computer-connections';
import { pairedComputerState } from './client/paired-computer-state';
import type { RemoteControlWindows } from './client/remote-windows';
import { encodeBase64Url, type DeviceKeyPair } from './crypto/device-key';
import type {
  RemoteControlDiagnostic,
  RemoteRelayStoppedDiagnostic,
} from './diagnostics';
import {
  REMOTE_SURFACES,
  type RemoteSurface,
} from '@canopy/desktop-shared/remote-control/surfaces';
import type { RemoteAppAdvisorSurface } from './host/app-advisor-surface';
import type { HostBridge } from './host/bridge-window';
import type { RemoteCoreAccess } from './host/remote-core-access';
import {
  HOST_FEATURES,
  accountUserIdFrom,
  authenticatedPresenceKind,
  decidePairedKind,
  hostedAgentSender,
  kindMayPairByProof,
  pairingProofMatches,
  verifyHostedDelegation,
} from './host/controller-profile';
import type { HostedChatAttribution } from './host/hosted-chat-dispatch';
import type { HostFileReader } from './host/file-reads';
import type { StoredStartPages } from './host/controller-url-writebacks';
import {
  RemoteHostSession,
  type RemoteSecretRequestPort,
} from './host/host-session';
import type {
  ControllerBotIdentityRead,
  ControllerBotImageUrlRead,
  ControllerCustomBotsRead,
} from './host/controller-bot-identity';
import type { MainWindowPushSource } from './host/main-window-pushes';
import type { RemoteUploadStore } from './host/uploads';
import {
  TunnelBudget,
  TunnelDialer,
  webPreviewControllerKind,
} from '@canopy/core-runtime/node/loopback-tunnel';
import { MAIN_TUNNEL_LISTENERS } from '../lib/loopback-listeners';
import {
  isServableHtmlFile,
  type HtmlFileServers,
} from './host/html-file-servers';
import type { AuthorizedFileRoots } from '../lib/authorized-file-open';
import type { RemoteWebPreviewStore } from './remote-web-preview-store';
import {
  RemoteWebPreviews,
  type WebPreviewPartition,
  type WebPreviewTrust,
  type WebPreviewTrustOutcome,
  type WebPreviewProxy,
} from './client/web-preview/web-previews';
import {
  upsertPairedDevice,
  type PairedDevice,
  type RemoteAccessStore,
  type RemoteControlFile,
} from './remote-access-store';
import type { AppComputerName } from './computer-name';
import {
  HelloParamsSchema,
  PairRequestParamsSchema,
  PairRequestResultSchema,
  buildPairingLink,
  REMOTE_METHODS,
  RemoteChannelUnavailableError,
  RemoteControllerRefusedError,
  isUnknownRemoteMethodError,
  type AppAdvisorWindowStateParams,
  type AccountProxySignInCallbackParams,
  type AccountProxySignInOpenParams,
  type McpSignInCallbackParams,
  type McpSignInCallbackResult,
  type McpSignInOpenParams,
  type DialogOpenResult,
  type HelloResult,
  type PairRequestParams,
  type PairRequestResult,
  type RemoteVersion,
  type RemoteSessionEndReason,
  type PreviewHtmlFileParams,
  type PreviewHtmlFileResult,
  type RemoteFileTarget,
} from './remote-protocol';
import type {
  RelayClientDiagnostic,
  RelayConnectionStatus,
  RemoteRelay,
} from './transport/relay-client';
import { RpcPeer } from './transport/rpc-peer';
import {
  RemoteSessionManager,
  type HandshakeAdmission,
  type SecureSession,
  type SessionGrant,
  type SessionState,
} from './transport/session-manager';

export type { RemoteControlWindows, RemoteRelay };

export interface AccountProxySignInListener {
  open(params: AccountProxySignInOpenParams): Promise<void>;
  end(state: string): void;
  closeAll(): void;
}

export interface McpSignInListener {
  open(params: McpSignInOpenParams): Promise<void>;
  end(state: string): void;
  closeAll(): void;
}

export interface RemoteRelayFactoryOptions {
  fetchToken: () => Promise<DeviceRelayTokenResponse>;
  deviceInfo: () => DeviceRelayDeviceInfo;
  features: () => readonly string[];
  onStatusChange: (status: RelayConnectionStatus, detail?: string) => void;
  onPeersChange: () => void;
  onDiagnostic: (diagnostic: RelayClientDiagnostic) => void;
}

export interface RemoteInventorySyncChange {
  cause: 'loaded' | 'set';
  allowIncoming: boolean;
  inventorySyncEnabled: boolean;
  deletePendingForUserIds: readonly string[];
}

export interface RemoteLiveShareHosting {
  hosting(): boolean;
  attach(relay: RemoteRelay, identity: () => DeviceKeyPair): () => void;
}

export interface RemoteControlServiceDeps {
  liveShare?: RemoteLiveShareHosting;
  recordPairing?: PairingTelemetryRecorder;
  recordTelemetry?: RemoteControlTelemetryRecorder;
  recordDiagnostic?: (diagnostic: RemoteControlDiagnostic) => void;
  store: RemoteAccessStore;
  createRelay: (options: RemoteRelayFactoryOptions) => RemoteRelay;
  fetchToken: (deviceId: string) => Promise<DeviceRelayTokenResponse>;
  prepareRelayRevocation?: () => ((deviceId: string) => Promise<void>) | null;
  signedInAccount: () => string | null;
  signedInAccountKeys?: () => ReadonlyArray<string>;
  wakeLock?: RemoteWakeLock;
  deviceName: () => string;
  computerName?: Pick<
    AppComputerName,
    'state' | 'loaded' | 'save' | 'onChange'
  >;
  orchestratorName?: {
    readonly read: () => string | undefined;
    readonly refresh: () => Promise<void>;
  };
  chatBotIdentity?: ControllerBotIdentityRead;
  botImageUrl?: ControllerBotImageUrlRead;
  botImageChanges?: (listener: () => void) => () => void;
  orchestratorPrimaryChatId?: () => Promise<string | null>;
  customBots?: ControllerCustomBotsRead;
  platform: DevicePlatform;
  onRemoteUpdatesAllowedChange?: () => void;
  webPreview?: {
    store: RemoteWebPreviewStore;
    flag: {
      isEnabled(): boolean;
      onChange(listener: () => void): () => void;
    };
    htmlFiles?: {
      servers: HtmlFileServers;
      authorize(target: RemoteFileTarget): Promise<AuthorizedFileRoots | null>;
    };
  };
  webPreviewController?: {
    startProxy(
      deviceId: string,
      hostName: () => string,
    ): Promise<WebPreviewProxy>;
    preparePartition(
      deviceId: string,
      proxy: WebPreviewProxy,
      trust: WebPreviewTrust,
    ): Promise<WebPreviewPartition>;
  };
  version: RemoteVersion;
  release?: LocalRelease;
  createBridge: (
    controllerDeviceId: string,
    surface: RemoteSurface,
    exactWorktreeBaseBranch: boolean,
    isAuthorized: () => boolean,
    oneWindow: boolean,
    readsSendRefusal: boolean,
    holdOwner: string,
    fullControl: boolean,
    controllerKind: DeviceKind,
    supportsCodexPersistentEffort: boolean,
    isOwnerDevice: () => boolean,
  ) => Promise<HostBridge>;
  phoneDecisionsEnabled?: () => boolean;
  releaseRemoteHolds?: (holdOwner: string) => Promise<void>;
  createAppAdvisorSurface?: (
    session: RemoteHostSession,
  ) => RemoteAppAdvisorSurface;
  mainWindowPushes: MainWindowPushSource;
  uploads: RemoteUploadStore;
  readHostFile: HostFileReader;
  storedStartPages?: StoredStartPages;
  openedFiles: RemoteUploadStore;
  markDownloaded: (path: string) => Promise<void>;
  openLocalFile: (path: string) => Promise<void>;
  openPreviewTab?: (deviceId: string, url: string) => Promise<void>;
  fileReadChunkBytes?: number;
  core?: RemoteCoreAccess;
  secretRequests?: RemoteSecretRequestPort;
  dispatchHostedChatCommand?: (
    request: unknown,
    attribution: HostedChatAttribution,
  ) => Promise<unknown>;
  hostedOrchestratorReads?: {
    readsChat(entryId: string, chatId: string): Promise<boolean>;
    readProject?(entryId: string, chatId: string): Promise<string | null>;
    turnStatus(request: unknown): Promise<unknown>;
    relevance?(request: unknown): Promise<unknown>;
  };
  hostedMessagingReads?: (
    channel: Exclude<HostedMessagingFirstPartyClient, 'slack'>,
  ) => {
    readsChat(entryId: string, chatId: string): Promise<boolean>;
    readProject?(entryId: string, chatId: string): Promise<string | null>;
    turnStatus(request: unknown): Promise<unknown>;
  };
  serveWorkflowWebhookCall?: (
    channel: string,
    request: unknown,
  ) => Promise<unknown>;
  serveBotTriggerDelivery?: (request: unknown) => Promise<unknown>;
  completeAccountProxySignIn?: (
    controllerDeviceId: string,
    callback: AccountProxySignInCallbackParams,
  ) => Promise<void>;
  createAccountProxySignIns?: (options: {
    forward: (callback: AccountProxySignInCallbackParams) => Promise<void>;
  }) => AccountProxySignInListener;
  completeMcpSignIn?: (
    from: { controllerDeviceId: string; session: object },
    callback: McpSignInCallbackParams,
  ) => Promise<McpSignInCallbackResult>;
  createMcpSignIns?: (options: {
    forward: (
      callback: McpSignInCallbackParams,
    ) => Promise<McpSignInCallbackResult>;
  }) => McpSignInListener;
  windows: RemoteControlWindows;
  windowlessSession?: WindowlessSessionPolicy;
  broadcastState: (state: RemoteControlState) => void;
  onInventorySyncSettingChanged?: (change: RemoteInventorySyncChange) => void;
  broadcastPairingEvent?: (event: RemoteControlPairingEvent) => void;
  readLegacyPortalOptIn: () => Promise<LegacyPortalOptInRead>;
  webOrigin: () => string;
  pairingWindowMs?: number;
  expectedPairingMs?: number;
  migrationRetryMs?: number;
  log?: (message: string, context?: unknown) => void;
  now?: () => number;
  discoveryWindowMs?: number;
}

interface ExpectedPairing {
  readonly account: string;
  readonly controllerDeviceId: string;
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface RemoteWakeLock {
  acquire(key: string, reason: string): void;
  release(key: string): void;
}

const DISCOVERY_WINDOW_MS = 5 * 60_000;
const PAIRING_DECISION_TIMEOUT_MS = 3 * 60_000;
const PAIRING_WINDOW_MS = 10 * 60_000;
const EXPECTED_PAIRING_MS = 2 * 60_000;
const ACCEPTING_POLL_MS = 200;
const PAIRING_SECRET_BYTES = 32;
const MIGRATION_RETRY_MS = 60_000;
const HOST_WAKE_LOCK_ID = 'host';

type RelayStop = Pick<
  RemoteRelayStoppedDiagnostic,
  'cause' | 'accountFormChanged'
>;

function accountKeyForm(account: string): string {
  return account.slice(0, Math.max(0, account.indexOf(':')));
}

const HOST_PRESENCE_GRACE_MS = 10_000;

interface PairingWindow {
  secret: Buffer;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

interface PairingAdmission {
  incomingEpoch: number;
  removalMark: number;
}

function pairingFailureFor(
  outcome: RemoteControlPairingRequestOutcome,
): RemoteControlPairingFailureReason {
  switch (outcome) {
    case 'declined':
      return 'denied';
    case 'timed-out':
      return 'expired';
    case 'approved':
    case 'cancelled':
    case 'failed':
      return 'cancelled';
  }
}

type ProofOutcome =
  | { approved: true }
  | { approved: false; reason: RemoteControlPairingFailureReason };

interface IncomingPairingEntry {
  view: RemoteIncomingPairing;
  publicKey: string;
  decide: (approve: boolean) => void;
  cancel: () => void;
}

interface OutgoingPairingEntry {
  telemetry?: PairingTelemetryAttempt;
  view: RemoteOutgoingPairing;
  rpc: RpcPeer | null;
  cancelled: boolean;
  committed: boolean;
}

const INVENTORY_ACCOUNT_KEY_FORMS_LIMIT = 10;

const INVENTORY_ACCOUNT_DIGESTS_LIMIT = 3;

function isCredentialDigest(key: string): boolean {
  return key.startsWith('key:');
}

function capAccountForms(
  keys: readonly string[],
  pinned: ReadonlySet<string>,
): string[] {
  const newest = keys
    .filter(isCredentialDigest)
    .slice(0, INVENTORY_ACCOUNT_DIGESTS_LIMIT);
  return keys.filter(
    (key) =>
      !isCredentialDigest(key) || newest.includes(key) || pinned.has(key),
  );
}

function accountKeyForms(
  forms: ReadonlyArray<readonly string[]>,
  signedIn: readonly string[],
): string[] {
  const same = (keys: readonly string[]): boolean =>
    keys.some((key) => signedIn.includes(key));
  return [...new Set([...signedIn, ...forms.filter(same).flat()])];
}

function inventoryKeyForms(
  file: RemoteControlFile,
): ReadonlyArray<readonly string[]> {
  if (file.inventoryAccountKeyForms !== undefined) {
    return file.inventoryAccountKeyForms;
  }
  return file.inventoryLastSignedInAccount === undefined
    ? []
    : [[file.inventoryLastSignedInAccount]];
}

function nextKeyForms(
  forms: ReadonlyArray<readonly string[]>,
  signedIn: readonly string[],
  pending: readonly string[],
): ReadonlyArray<readonly string[]> {
  if (signedIn.length === 0) return forms;
  const pinned = new Set(pending);
  const same = (keys: readonly string[]): boolean =>
    keys.some((key) => signedIn.includes(key));
  const merged = capAccountForms(accountKeyForms(forms, signedIn), pinned);
  return [merged, ...forms.filter((keys) => !same(keys))].filter(
    (keys, index) =>
      index < INVENTORY_ACCOUNT_KEY_FORMS_LIMIT ||
      keys.some((key) => pinned.has(key)),
  );
}

function sameKeyForms(
  left: ReadonlyArray<readonly string[]>,
  right: ReadonlyArray<readonly string[]>,
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (keys, i) =>
        keys.length === right[i]?.length &&
        keys.every((key, j) => right[i]?.[j] === key),
    )
  );
}

const DELIVERY_ONLY_CLIENTS: ReadonlySet<string> = new Set([
  'bot-triggers',
  'webhook-workflow',
]);

export class RemoteControlService {
  private relay: RemoteRelay | null = null;
  private sessions: RemoteSessionManager | null = null;
  private relayAccount: string | null = null;
  private liveShareDetach: (() => void) | null = null;
  private relayAccountKeys: ReadonlySet<string> = new Set();
  private hostWakeLockHeld = false;
  private relayStartedAt = 0;
  private relayStatus: RelayConnectionStatus = 'stopped';
  private relayDetail: string | null = null;
  private discoveryUntil = 0;
  private discoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly presenceGrace = new WeakMap<SecureSession, boolean>();
  private readonly presenceGraceTimers = new Map<
    SecureSession,
    ReturnType<typeof setTimeout>
  >();
  private reconcileChain: Promise<void> = Promise.resolve();
  private readonly hostSessions = new Set<RemoteHostSession>();
  private readonly controllingSessions = new Set<RemoteHostSession>();
  private lastControllingSessionEndedAt: number | null = null;
  private readonly appAdvisorSurfaces = new Map<
    RemoteHostSession,
    RemoteAppAdvisorSurface
  >();
  private readonly connections = new Map<string, RemoteHostConnection>();
  private readonly windowless: PairedComputerConnections;
  private readonly unpairingHosts = new Set<string>();
  private readonly incoming = new Map<string, IncomingPairingEntry>();
  private outgoing: OutgoingPairingEntry | null = null;
  private readonly revokingControllers = new Set<string>();
  private disallowingIncoming = 0;
  private disallowingRemoteUpdates = 0;
  private settingsCache: {
    allowIncoming: boolean;
    allowRemoteUpdates: boolean;
  } = { allowIncoming: false, allowRemoteUpdates: false };
  private lastRemoteUpdatesAllowed = false;
  private lastWebPreviewAllowed = false;
  private readonly webPreviewDialers = new Map<
    RemoteHostSession,
    { dialer: TunnelDialer; create: () => TunnelDialer }
  >();
  private readonly stopWatchingWebPreviewFlag: (() => void) | null;
  private readonly webPreviews: RemoteWebPreviews | null;
  private readonly webPreviewBudgets = new Map<string, TunnelBudget>();
  private readonly webPreviewPaused = new Map<string, number>();
  private inventorySyncSettingLoaded = false;
  private inventoryDeleteStatus: RemoteControlInventoryDeleteStatus = 'idle';
  private inventoryAccountKeyFormsCache: ReadonlyArray<readonly string[]> = [];
  private controllerNames = new Map<string, string>();
  private pairingWindow: PairingWindow | null = null;
  private proofChain: Promise<unknown> = Promise.resolve();
  private incomingEpoch = 0;
  private allowIncomingGeneration = 0;
  private removalCounter = 0;
  private readonly removalMarks = new Map<string, number>();
  private readonly agentRoots = new Map<string, string>();
  private readonly sessionExpiries = new Map<
    RemoteHostSession,
    { expiresAt: number; timer: ReturnType<typeof setTimeout> }
  >();
  private migrationRun: Promise<void> | null = null;
  private readonly sessionEndReasons = new Map<
    RemoteHostSession,
    RemoteControlSessionEndReason
  >();
  private pairingWindowConsumed = false;
  private expectedPairing: ExpectedPairing | null = null;
  private migrationTimer: ReturnType<typeof setTimeout> | null = null;
  private identityCache: { deviceId: string; publicKey: string } | null = null;
  private broadcastScheduled = false;
  private relayName: string | null = null;
  private readonly stopFollowingName: (() => void) | null;
  private disposed = false;
  private stoppingRelay = false;

  constructor(private readonly deps: RemoteControlServiceDeps) {
    this.windowless = new PairedComputerConnections({
      policy: deps.windowlessSession ?? null,
      version: deps.version,
      ...(deps.release ? { release: deps.release } : {}),
      ...(deps.log ? { log: deps.log } : {}),
      connect: (computer): Promise<SecureSession> =>
        this.connectControl(computer),
    });
    const webPreviewFlag = deps.webPreview?.flag;
    const controller = deps.webPreviewController;
    this.webPreviews =
      webPreviewFlag && controller
        ? new RemoteWebPreviews({
            connection: (deviceId): RemoteHostConnection | null =>
              this.connections.get(deviceId) ?? null,
            allowed: (): boolean => webPreviewFlag.isEnabled(),
            startProxy: (deviceId): Promise<WebPreviewProxy> =>
              controller.startProxy(
                deviceId,
                () =>
                  this.connections.get(deviceId)?.hostInfo?.name ??
                  'the other computer',
              ),
            preparePartition: (
              deviceId,
              proxy,
              trust,
            ): Promise<WebPreviewPartition> =>
              controller.preparePartition(deviceId, proxy, trust),
            ...(deps.log
              ? {
                  log: (message, fields): void => deps.log?.(message, fields),
                }
              : {}),
          })
        : null;
    this.stopFollowingName =
      deps.computerName?.onChange(() => {
        this.announceName();
        this.scheduleBroadcast();
      }) ?? null;
    this.stopWatchingWebPreviewFlag =
      webPreviewFlag?.onChange(() => {
        this.noteWebPreviewAllowed();
        this.webPreviews?.updateAll();
      }) ?? null;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  async initialize(): Promise<void> {
    await this.refreshCaches();
    await this.migrateOptIn().catch((error: unknown) => {
      this.deps.log?.('Remote control opt-in migration failed', error);
      this.scheduleMigrationRetry();
    });
    await this.deps.uploads.pruneExpired().catch(() => undefined);
    await this.deps.openedFiles.pruneExpired().catch(() => undefined);
    await this.reconcile();
  }

  reconcile(): Promise<void> {
    const run = this.reconcileChain.then(() => this.reconcileNow());
    this.reconcileChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async reconcileNow(): Promise<void> {
    if (this.disposed) return;
    const settings = await this.refreshCaches();
    const account = this.deps.signedInAccount();
    const signedInKeys = this.signedInAccountKeys();
    if (
      settings.inventoryLastSignedInAccount !== undefined ||
      !sameKeyForms(
        inventoryKeyForms(settings),
        nextKeyForms(
          inventoryKeyForms(settings),
          signedInKeys,
          settings.inventoryDeletePendingForUserIds ?? [],
        ),
      )
    ) {
      await this.rememberInventoryAccountKeys(signedInKeys);
    }
    if (this.relay && this.relayAccount !== account && account !== null) {
      this.adoptSameAccountKey(account);
    }
    if (this.relay && this.relayAccount !== account) {
      this.cancelOutgoing();
      this.stopRelay(
        account === null || this.relayAccount === null
          ? { cause: 'signed_out' }
          : {
              cause: 'account_changed',
              accountFormChanged:
                accountKeyForm(this.relayAccount) !== accountKeyForm(account),
            },
      );
    }
    const wanted =
      account !== null &&
      (settings.allowIncoming ||
        settings.pairedHosts.length > 0 ||
        this.discoveryUntil > this.now() ||
        this.pairingInProgress() ||
        this.deps.liveShare?.hosting() === true);
    if (wanted && account !== null && !this.relay) {
      await this.startRelay(account);
    } else if (!wanted && this.relay) {
      this.stopRelay({ cause: 'not_wanted' });
    } else if (this.relay) {
      this.relay.announce();
    } else if (!wanted) {
      this.relayStatus = 'stopped';
      this.relayDetail = null;
    }
    this.scheduleBroadcast();
  }

  private adoptSameAccountKey(account: string): void {
    const keys = new Set([
      account,
      ...(this.deps.signedInAccountKeys?.() ?? []),
    ]);
    const relayKeys = this.relayAccountKeys;
    if (!Array.from(keys).some((key) => relayKeys.has(key))) return;
    this.deps.log?.('Remote control account key changed form', {
      from:
        this.relayAccount === null ? null : accountKeyForm(this.relayAccount),
      to: accountKeyForm(account),
    });
    this.relayAccount = account;
    this.relayAccountKeys = keys;
  }

  private pairingInProgress(): boolean {
    const status = this.outgoing?.view.status;
    return status === 'connecting' || status === 'awaiting-approval';
  }

  dispose(): void {
    this.disposed = true;
    if (this.discoveryTimer) clearTimeout(this.discoveryTimer);
    this.discoveryTimer = null;
    if (this.migrationTimer) clearTimeout(this.migrationTimer);
    this.migrationTimer = null;
    this.endPairingWindow('disabled');
    this.stopRelay({ cause: 'dispose' });
    this.stopFollowingName?.();
    this.stopWatchingWebPreviewFlag?.();
    this.webPreviews?.closeAll();
    this.deps.webPreview?.htmlFiles?.servers.closeAll();
    this.deps.webPreview?.store.dispose();
  }

  migrateOptIn(): Promise<void> {
    this.migrationRun ??= this.runOptInMigration().finally(() => {
      this.migrationRun = null;
    });
    return this.migrationRun;
  }

  private async runOptInMigration(): Promise<void> {
    if (this.disposed) return;
    const settings = await this.deps.store.read();
    if (settings.migratedOptIn === true) return;
    const generation = this.allowIncomingGeneration;
    let portal: LegacyPortalOptInRead;
    try {
      portal = await this.deps.readLegacyPortalOptIn();
    } catch {
      portal = { reliable: false };
    }
    if (!portal.reliable) {
      this.scheduleMigrationRetry();
      return;
    }
    const remoteControlActive = portal.active;
    await this.deps.store.update((current) => {
      if (current.migratedOptIn === true) return current;
      const explicit = generation !== this.allowIncomingGeneration;
      return {
        ...current,
        allowIncoming: explicit
          ? current.allowIncoming
          : current.allowIncoming || remoteControlActive,
        migratedOptIn: true,
      };
    });
    if (this.migrationTimer) clearTimeout(this.migrationTimer);
    this.migrationTimer = null;
    await this.refreshCaches();
    this.scheduleBroadcast();
    if (!this.disposed) void this.reconcile().catch(() => undefined);
  }

  private scheduleMigrationRetry(): void {
    if (this.disposed || this.migrationTimer) return;
    this.migrationTimer = setTimeout(() => {
      this.migrationTimer = null;
      void this.migrateOptIn().catch(() => this.scheduleMigrationRetry());
    }, this.deps.migrationRetryMs ?? MIGRATION_RETRY_MS);
    this.migrationTimer.unref?.();
  }

  private async refreshCaches(): Promise<
    Awaited<ReturnType<RemoteAccessStore['read']>>
  > {
    const settings = await this.deps.store.read();
    await this.deps.webPreview?.store.read();
    this.setSettingsCache({
      allowIncoming: settings.allowIncoming,
      allowRemoteUpdates: this.remoteUpdatesSetting(settings),
    });
    this.inventoryAccountKeyFormsCache = inventoryKeyForms(settings);
    if (!this.inventorySyncSettingLoaded) {
      this.inventorySyncSettingLoaded = true;
      this.deps.onInventorySyncSettingChanged?.({
        cause: 'loaded',
        allowIncoming: settings.allowIncoming,
        inventorySyncEnabled: settings.inventorySyncEnabled ?? true,
        deletePendingForUserIds:
          settings.inventoryDeletePendingForUserIds ?? [],
      });
    }
    this.controllerNames = new Map(
      settings.pairedControllers.map((controller) => [
        controller.deviceId,
        controller.name,
      ]),
    );
    return settings;
  }

  loadedDeviceId(): string | null {
    return this.identityCache?.deviceId ?? null;
  }

  async savedDeviceId(): Promise<string | null> {
    if (this.identityCache) return this.identityCache.deviceId;
    return (await this.deps.store.savedIdentity())?.deviceId ?? null;
  }

  private async ensureIdentity(): Promise<DeviceKeyPair> {
    const identity = await this.deps.store.identity();
    this.identityCache = {
      deviceId: identity.deviceId,
      publicKey: identity.publicKey,
    };
    return identity;
  }

  private async startRelay(account: string): Promise<void> {
    let identity: DeviceKeyPair;
    try {
      identity = await this.ensureIdentity();
    } catch (error) {
      this.relayStatus = 'unavailable';
      this.relayDetail =
        error instanceof Error
          ? error.message
          : 'Remote control is unavailable.';
      this.deps.log?.('Remote control identity is unavailable', error);
      return;
    }
    if (this.disposed) return;
    const relay = this.deps.createRelay({
      fetchToken: async () => {
        const [token] = await Promise.all([
          this.deps.fetchToken(identity.deviceId),
          this.deps.computerName?.loaded(),
        ]);
        return token;
      },
      deviceInfo: () => this.deviceInfo(),
      features: () =>
        this.deps.liveShare?.hosting() === true
          ? [DEVICE_RELAY_FEATURE_LIVE_SHARE]
          : [],
      onStatusChange: (status, detail) => {
        if (status !== this.relayStatus) {
          this.deps.log?.('Remote control relay status changed', {
            status,
            previous: this.relayStatus,
          });
        }
        this.relayStatus = status;
        this.relayDetail = detail ?? null;
        if (status === 'connected') {
          this.announceName();
          this.retryHostConnections();
        }
        this.scheduleBroadcast();
      },
      onPeersChange: () => {
        this.retryHostConnections();
        this.windowless.noteStatesChanged();
        this.scheduleBroadcast();
      },
      onDiagnostic: (remoteRelayConnection) => {
        this.diagnostic({
          kind: 'remote_relay_connection',
          remoteRelayConnection,
        });
        this.deps.log?.(
          'Remote control relay connection',
          remoteRelayConnection,
        );
      },
    });
    this.relay = relay;
    this.relayAccount = account;
    this.relayAccountKeys = new Set([
      account,
      ...(this.deps.signedInAccountKeys?.() ?? []),
    ]);
    this.relayStartedAt = this.now();
    this.sessions = new RemoteSessionManager({
      transport: relay,
      identity: (): DeviceKeyPair => identity,
      authorize: (request: HandshakeAdmission): Promise<SessionGrant | null> =>
        this.authorizeHandshake(request),
      onIncomingSession: (session: SecureSession): void =>
        this.handleIncomingSession(session),
      onSessionClosed: (remoteSessionClosed): void => {
        this.diagnostic({ kind: 'remote_session_closed', remoteSessionClosed });
        this.deps.log?.('Remote control session closed', remoteSessionClosed);
      },
    });
    this.sessions.onSessionStateChange((session, state) =>
      this.handleSessionStateChange(session, state),
    );
    this.liveShareDetach =
      this.deps.liveShare?.attach(relay, () => identity) ?? null;
    relay.start();
  }

  handleSystemResume(): void {
    this.relay?.reconnectNow();
  }

  private handleSessionStateChange(
    session: SecureSession,
    state: SessionState,
  ): void {
    if (session.role !== 'initiator' || session.purpose !== 'control') return;
    if (state === 'active') {
      clearTimeout(this.presenceGraceTimers.get(session));
      this.presenceGraceTimers.delete(session);
      this.presenceGrace.delete(session);
    } else if (!this.presenceGrace.has(session)) {
      this.presenceGrace.set(session, true);
      const timer = setTimeout(() => {
        this.presenceGraceTimers.delete(session);
        this.presenceGrace.set(session, false);
        this.windowless.noteStatesChanged();
        this.scheduleBroadcast();
      }, HOST_PRESENCE_GRACE_MS);
      timer.unref?.();
      this.presenceGraceTimers.set(session, timer);
    }
    this.scheduleBroadcast();
  }

  private inPresenceGrace(hostDeviceId: string): boolean {
    return (this.sessions?.suspendedSessions(hostDeviceId) ?? []).some(
      (session) => this.presenceGrace.get(session) === true,
    );
  }

  private retryHostConnections(): void {
    const online = new Set(
      (this.relay?.peers ?? []).map((peer) => peer.deviceId),
    );
    this.connections.forEach((connection, deviceId) => {
      if (online.has(deviceId)) connection.retryNow();
    });
    this.windowless.retryNow((deviceId) => online.has(deviceId));
  }

  private stopRelay(stop: RelayStop): void {
    this.stoppingRelay = true;
    try {
      this.stopRelayNow(stop);
    } finally {
      this.stoppingRelay = false;
    }
  }

  private stopRelayNow(stop: RelayStop): void {
    if (this.relay) {
      const remoteRelayStopped: RemoteRelayStoppedDiagnostic = {
        ...stop,
        relayStatus: this.relayStatus,
        uptimeMs: Math.max(0, this.now() - this.relayStartedAt),
        hostSessions: this.hostSessions.size,
        hostConnections: this.connections.size,
      };
      this.diagnostic({ kind: 'remote_relay_stopped', remoteRelayStopped });
      this.deps.log?.('Remote control relay stopped', remoteRelayStopped);
    }
    for (const [deviceId, connection] of Array.from(this.connections)) {
      connection.release();
      this.deps.windows.close(deviceId);
    }
    this.connections.clear();
    this.windowless.closeAll();
    this.endPairingWindow('disabled');
    this.clearExpectedPairing();
    for (const session of Array.from(this.hostSessions))
      session.close('shutdown');
    this.setHostWakeLock(false);
    for (const entry of Array.from(this.incoming.values())) entry.cancel();
    if (this.pairingInProgress()) this.cancelOutgoing();
    this.sessions?.dispose();
    this.sessions = null;
    this.liveShareDetach?.();
    this.liveShareDetach = null;
    for (const timer of this.presenceGraceTimers.values()) clearTimeout(timer);
    this.presenceGraceTimers.clear();
    this.relay?.stop();
    this.relay = null;
    this.relayAccount = null;
    this.relayAccountKeys = new Set();
    this.relayStatus = 'stopped';
    this.relayDetail = null;
    this.scheduleBroadcast();
  }

  private setHostWakeLock(held: boolean): void {
    const wakeLock = this.deps.wakeLock;
    if (!wakeLock || held === this.hostWakeLockHeld) return;
    this.hostWakeLockHeld = held;
    try {
      if (held) {
        wakeLock.acquire(
          ...wakeLockHolder('remote-session', HOST_WAKE_LOCK_ID),
        );
      } else {
        wakeLock.release(
          wakeLockHolderKey('remote-session', HOST_WAKE_LOCK_ID),
        );
      }
    } catch (error) {
      this.deps.log?.('Remote control wake lock failed', error);
    }
  }

  private announceName(): void {
    if (this.deps.deviceName() !== this.relayName) this.relay?.announce();
  }

  private deviceInfo(): DeviceRelayDeviceInfo {
    const identity = this.identityOrThrow();
    this.relayName = this.deps.deviceName();
    return {
      deviceId: identity.deviceId,
      name: this.relayName,
      platform: this.deps.platform,
      appVersion: this.deps.version.appVersion,
      publicKey: identity.publicKey,
      acceptsRemoteControl: this.settingsCache.allowIncoming,
    };
  }

  private identityOrThrow(): { deviceId: string; publicKey: string } {
    if (!this.identityCache) {
      throw new Error('Remote control identity is not loaded.');
    }
    return this.identityCache;
  }

  async getState(
    request: { discover?: boolean } = {},
  ): Promise<RemoteControlState> {
    if (request.discover) {
      const windowMs = this.deps.discoveryWindowMs ?? DISCOVERY_WINDOW_MS;
      this.discoveryUntil = this.now() + windowMs;
      if (this.discoveryTimer) clearTimeout(this.discoveryTimer);
      this.discoveryTimer = setTimeout(() => {
        this.discoveryTimer = null;
        this.discoveryUntil = 0;
        void this.reconcile().catch(() => undefined);
      }, windowMs);
      this.discoveryTimer.unref?.();
      await this.reconcile();
    }
    return this.snapshot();
  }

  private async snapshot(): Promise<RemoteControlState> {
    const settings = await this.refreshCaches();
    const identity = this.identityCache;
    const peers = new Map(
      (this.relay?.peers ?? []).map((peer) => [peer.deviceId, peer]),
    );
    const connectedControllers = new Set(
      Array.from(this.hostSessions).map(
        (session) => session.attributedDeviceId,
      ),
    );
    const pairedHostIds = new Set(
      settings.pairedHosts.map((host) => host.deviceId),
    );
    return {
      available: true,
      signedIn: this.deps.signedInAccount() !== null,
      relayStatus: this.relayStatus,
      relayDetail: this.relayDetail,
      thisDevice: identity
        ? {
            deviceId: identity.deviceId,
            name: this.deps.deviceName(),
            platform: this.deps.platform,
          }
        : null,
      ...(this.deps.computerName && {
        computerName: this.deps.computerName.state(),
      }),
      allowIncoming: settings.allowIncoming,
      allowRemoteUpdates: this.remoteUpdatesSetting(settings),
      allowWebPreview: this.deps.webPreview?.store.peek() ?? false,
      webPreviewChoiceUnread:
        this.deps.webPreview?.store.choiceUnread() ?? false,
      inventorySyncEnabled: settings.inventorySyncEnabled ?? true,
      inventoryDeleteStatus: this.inventoryDeleteStatus,
      hosts: settings.pairedHosts.map((host) => {
        const connection = this.connections.get(host.deviceId);
        const peer = peers.get(host.deviceId);
        return {
          deviceId: host.deviceId,
          name: peer?.name ?? host.name,
          platform: peer?.platform ?? host.platform,
          pairedAt: host.pairedAt,
          online:
            (peer !== undefined && peer.acceptsRemoteControl) ||
            this.inPresenceGrace(host.deviceId),
          connection: connection?.status ?? 'idle',
          error: connection?.error ?? null,
          ended: connection?.ended ?? false,
          update: connection?.update ?? null,
        };
      }),
      controllers: settings.pairedControllers.map((controller) => {
        const peer = peers.get(controller.deviceId);
        return {
          deviceId: controller.deviceId,
          name: peer?.name ?? controller.name,
          platform: peer?.platform ?? controller.platform,
          kind: deviceKindOrDefault(controller),
          pairedAt: controller.pairedAt,
          online: peer !== undefined,
          connected: connectedControllers.has(controller.deviceId),
          hostedSessions: this.hostedChildren(controller.deviceId),
        };
      }),
      discoverable: Array.from(peers.values())
        .filter(
          (peer) =>
            peer.acceptsRemoteControl && !pairedHostIds.has(peer.deviceId),
        )
        .map((peer) => ({
          deviceId: peer.deviceId,
          name: peer.name,
          platform: peer.platform,
        })),
      outgoingPairing: this.outgoing ? { ...this.outgoing.view } : null,
      incomingPairings: Array.from(this.incoming.values()).map((entry) => ({
        ...entry.view,
      })),
      pairingWindow: this.pairingWindow
        ? { expiresAt: new Date(this.pairingWindow.expiresAt).toISOString() }
        : null,
    };
  }

  private hostedChildren(
    rootDeviceId: string,
  ): RemoteControlState['controllers'][number]['hostedSessions'] {
    const children: RemoteControlState['controllers'][number]['hostedSessions'] =
      [];
    for (const [session, expiry] of Array.from(this.sessionExpiries)) {
      if (
        session.attributedDeviceId === rootDeviceId &&
        session.controllerDeviceId !== rootDeviceId
      ) {
        children.push({
          deviceId: session.controllerDeviceId,
          expiresAt: new Date(expiry.expiresAt).toISOString(),
        });
      }
    }
    return children;
  }

  private diagnostic(diagnostic: RemoteControlDiagnostic): void {
    try {
      this.deps.recordDiagnostic?.(diagnostic);
    } catch {}
  }

  private telemetry(event: RemoteControlTelemetryEvent): void {
    try {
      this.deps.recordTelemetry?.(event);
    } catch {}
  }

  private endHostSession(
    session: RemoteHostSession,
    reason: RemoteSessionEndReason,
    telemetryReason: RemoteControlSessionEndReason,
  ): void {
    if (!this.sessionEndReasons.has(session)) {
      this.sessionEndReasons.set(session, telemetryReason);
    }
    session.end(reason);
  }

  private emitPairingEvent(event: RemoteControlPairingEvent): void {
    if (this.disposed) return;
    try {
      this.deps.broadcastPairingEvent?.(event);
    } catch (error) {
      this.deps.log?.('Remote control pairing event failed to send', error);
    }
  }

  private scheduleBroadcast(): void {
    if (this.broadcastScheduled || this.disposed) return;
    this.broadcastScheduled = true;
    setImmediate(() => {
      this.broadcastScheduled = false;
      void this.snapshot().then(
        (state) => this.deps.broadcastState(state),
        () => undefined,
      );
    });
  }

  private remoteUpdatesSetting(settings: {
    allowRemoteUpdates?: boolean | undefined;
  }): boolean {
    return settings.allowRemoteUpdates ?? this.deps.platform !== 'linux';
  }

  remoteUpdatesAllowed(): boolean {
    return (
      this.disallowingRemoteUpdates === 0 &&
      this.disallowingIncoming === 0 &&
      this.settingsCache.allowIncoming &&
      this.settingsCache.allowRemoteUpdates
    );
  }

  private setSettingsCache(next: RemoteControlService['settingsCache']): void {
    this.settingsCache = next;
    this.noteRemoteUpdatesAllowed();
    this.noteWebPreviewAllowed();
  }

  private noteRemoteUpdatesAllowed(): void {
    const allowed = this.remoteUpdatesAllowed();
    if (allowed === this.lastRemoteUpdatesAllowed) return;
    this.lastRemoteUpdatesAllowed = allowed;
    this.deps.onRemoteUpdatesAllowedChange?.();
  }

  webPreviewAllowed(): boolean {
    const webPreview = this.deps.webPreview;
    return (
      webPreview !== undefined &&
      this.disallowingIncoming === 0 &&
      this.settingsCache.allowIncoming &&
      webPreview.store.peek() &&
      webPreview.flag.isEnabled()
    );
  }

  private noteWebPreviewAllowed(): void {
    const allowed = this.webPreviewAllowed();
    if (allowed === this.lastWebPreviewAllowed) return;
    this.lastWebPreviewAllowed = allowed;
    if (allowed) return;
    this.deps.webPreview?.htmlFiles?.servers.closeAll();
    const endingAllControl =
      this.disallowingIncoming > 0 || !this.settingsCache.allowIncoming;
    for (const [hostSession, entry] of Array.from(this.webPreviewDialers)) {
      entry.dialer.close();
      if (endingAllControl) continue;
      if (hostSession.carriedPreviewData) {
        this.webPreviewDialers.delete(hostSession);
        hostSession.endWithoutResume();
      } else {
        entry.dialer = entry.create();
      }
    }
  }

  private async serveHtmlFile(
    controllerDeviceId: string,
    params: PreviewHtmlFileParams,
  ): Promise<PreviewHtmlFileResult> {
    const htmlFiles = this.deps.webPreview?.htmlFiles;
    if (!htmlFiles || this.webPreviewPaused.has(controllerDeviceId))
      throw new RemoteControllerRefusedError(
        'Web preview is not available for this computer.',
      );
    const roots = await htmlFiles.authorize(params);
    if (roots === null)
      throw new RemoteControllerRefusedError(
        'Only a project file opens in a preview tab.',
      );
    const served = await htmlFiles.servers.serve(
      controllerDeviceId,
      params.absolutePath,
      roots,
    );
    if (
      !this.webPreviewAllowed() ||
      this.webPreviewPaused.has(controllerDeviceId)
    ) {
      htmlFiles.servers.closeFor(controllerDeviceId);
      throw new RemoteControllerRefusedError(
        'Web preview is not available for this computer.',
      );
    }
    return served;
  }

  private webPreviewBudget(deviceId: string): TunnelBudget {
    let budget = this.webPreviewBudgets.get(deviceId);
    if (!budget) {
      budget = new TunnelBudget();
      this.webPreviewBudgets.set(deviceId, budget);
    }
    return budget;
  }

  private pauseWebPreviewFor(deviceId: string): () => void {
    this.deps.webPreview?.htmlFiles?.servers.closeFor(deviceId);
    this.webPreviewPaused.set(
      deviceId,
      (this.webPreviewPaused.get(deviceId) ?? 0) + 1,
    );
    for (const [hostSession, entry] of Array.from(this.webPreviewDialers)) {
      if (hostSession.controllerDeviceId !== deviceId) continue;
      entry.dialer.close();
      if (hostSession.carriedPreviewData) {
        this.webPreviewDialers.delete(hostSession);
        hostSession.endWithoutResume();
      } else {
        entry.dialer = entry.create();
      }
    }
    return (): void => {
      const left = (this.webPreviewPaused.get(deviceId) ?? 1) - 1;
      if (left > 0) this.webPreviewPaused.set(deviceId, left);
      else this.webPreviewPaused.delete(deviceId);
    };
  }

  async setAllowWebPreview(allow: boolean): Promise<RemoteControlState> {
    const webPreview = this.deps.webPreview;
    if (!webPreview) throw new Error('Web preview is not available.');
    const saving = webPreview.store.set(allow);
    this.noteWebPreviewAllowed();
    try {
      await saving;
    } finally {
      this.noteWebPreviewAllowed();
      this.scheduleBroadcast();
    }
    return this.snapshot();
  }

  controllerPairing(deviceId: string): boolean | undefined {
    if (this.revokingControllers.has(deviceId)) return false;
    return this.deps.store.hasPairedController(deviceId);
  }

  incomingSwitchedOff(): boolean {
    return !this.incomingAllowed();
  }

  agentPairing(connectionId: string): boolean | undefined {
    const rootDeviceId = this.agentRoots.get(connectionId);
    return rootDeviceId === undefined
      ? undefined
      : this.hostedRootStillPaired(rootDeviceId);
  }

  controllerName(deviceId: string): string | null {
    return this.controllerNames.get(deviceId) ?? null;
  }

  async setAllowRemoteUpdates(allow: boolean): Promise<RemoteControlState> {
    const saving = this.deps.store.update((current) => ({
      ...current,
      allowRemoteUpdates: allow,
    }));
    if (!allow) {
      this.disallowingRemoteUpdates += 1;
      this.setSettingsCache({
        ...this.settingsCache,
        allowRemoteUpdates: false,
      });
    }
    try {
      await saving;
      this.setSettingsCache({
        ...this.settingsCache,
        allowRemoteUpdates: allow,
      });
    } finally {
      if (!allow) {
        this.disallowingRemoteUpdates -= 1;
        this.noteRemoteUpdatesAllowed();
      }
    }
    this.scheduleBroadcast();
    return this.snapshot();
  }

  async setInventorySyncEnabled(enabled: boolean): Promise<RemoteControlState> {
    const keys = this.signedInAccountKeys();
    const saved = await this.deps.store.update((current) => {
      const forms = nextKeyForms(
        inventoryKeyForms(current),
        keys,
        current.inventoryDeletePendingForUserIds ?? [],
      );
      const accountKeys = forms[0] ?? [];
      const stored = current.inventoryDeletePendingForUserIds ?? [];
      const accountPending = stored.some((key) => accountKeys.includes(key));
      let next = stored;
      if (enabled) next = stored.filter((key) => !accountKeys.includes(key));
      else if (accountKeys.length > 0 && !accountPending)
        next = [...stored, ...accountKeys];
      return {
        ...current,
        inventorySyncEnabled: enabled,
        inventoryDeletePendingForUserIds: next.length > 0 ? next : undefined,
        inventoryAccountKeyForms:
          forms.length > 0 ? forms.map((form) => [...form]) : undefined,
        inventoryLastSignedInAccount: undefined,
      };
    });
    this.inventoryAccountKeyFormsCache = inventoryKeyForms(saved);
    const pending = saved.inventoryDeletePendingForUserIds ?? [];
    this.inventoryDeleteStatus = pending.length === 0 ? 'idle' : 'pending';
    this.deps.onInventorySyncSettingChanged?.({
      cause: 'set',
      allowIncoming: saved.allowIncoming,
      inventorySyncEnabled: enabled,
      deletePendingForUserIds: pending,
    });
    this.scheduleBroadcast();
    return this.snapshot();
  }

  private async rememberInventoryAccountKeys(
    signedInKeys: readonly string[],
  ): Promise<void> {
    try {
      const saved = await this.deps.store.update((current) => {
        const next = nextKeyForms(
          inventoryKeyForms(current),
          signedInKeys,
          current.inventoryDeletePendingForUserIds ?? [],
        );
        return {
          ...current,
          inventoryAccountKeyForms:
            next.length > 0 ? next.map((form) => [...form]) : undefined,
          inventoryLastSignedInAccount: undefined,
        };
      });
      this.inventoryAccountKeyFormsCache = inventoryKeyForms(saved);
    } catch (error) {
      this.deps.log?.(
        'Remote control could not save the signed-in account',
        error,
      );
    }
  }

  async clearInventoryDeletePending(
    accountKeys: readonly string[],
  ): Promise<void> {
    const done = new Set(accountKeys);
    await this.deps.store.update((current) => {
      const stored = current.inventoryDeletePendingForUserIds ?? [];
      if (!stored.some((key) => done.has(key))) return current;
      const next = stored.filter((key) => !done.has(key));
      return {
        ...current,
        inventoryDeletePendingForUserIds: next.length > 0 ? next : undefined,
      };
    });
  }

  setInventoryDeleteStatus(status: RemoteControlInventoryDeleteStatus): void {
    if (this.inventoryDeleteStatus === status) return;
    this.inventoryDeleteStatus = status;
    this.scheduleBroadcast();
  }

  inventoryAccountKeys(): string[] {
    const keys = this.signedInAccountKeys();
    if (keys.length === 0) return [];
    return [...accountKeyForms(this.inventoryAccountKeyFormsCache, keys)];
  }

  signedInAccountKeys(): string[] {
    const primary = this.deps.signedInAccount();
    if (primary === null) return [];
    const others = (this.deps.signedInAccountKeys?.() ?? []).filter(
      (key) => key !== primary,
    );
    return [primary, ...others];
  }

  hasConnectedController(): boolean {
    return this.hostSessions.size > 0;
  }

  lastControlledAt(): number | null {
    return this.controllingSessions.size > 0
      ? performance.now()
      : this.lastControllingSessionEndedAt;
  }

  async setComputerName(
    typed: string,
  ): Promise<RemoteControlSetComputerNameResult> {
    const { computerName } = this.deps;
    const problem = computerName
      ? await computerName.save(typed)
      : 'unreachable';
    return { state: await this.snapshot(), problem };
  }

  async setAllowIncoming(allow: boolean): Promise<RemoteControlState> {
    this.allowIncomingGeneration += 1;
    const saving = this.deps.store.update((current) => ({
      ...current,
      allowIncoming: allow,
      migratedOptIn: true,
    }));
    if (!allow) {
      this.disallowingIncoming += 1;
      this.incomingEpoch += 1;
      this.setSettingsCache({ ...this.settingsCache, allowIncoming: false });
      this.relay?.announce();
      this.endPairingWindow('disabled');
      this.clearExpectedPairing();
      this.endAllControl();
    }
    try {
      await saving;
    } finally {
      if (!allow) {
        this.endAllControl();
        this.disallowingIncoming -= 1;
      }
      this.setSettingsCache({ ...this.settingsCache, allowIncoming: allow });
    }
    await this.reconcile();
    return this.snapshot();
  }

  async forgetDevice(
    request: RemoteControlForgetDeviceRequest,
  ): Promise<RemoteControlState> {
    if (request.role === 'host') {
      this.unpairingHosts.add(request.deviceId);
      this.windowless.close(request.deviceId);
      try {
        await this.deps.store.update((current) => ({
          ...current,
          pairedHosts: current.pairedHosts.filter(
            (host) => host.deviceId !== request.deviceId,
          ),
        }));
      } finally {
        this.connections.get(request.deviceId)?.release();
        this.connections.delete(request.deviceId);
        this.windowless.close(request.deviceId);
        this.unpairingHosts.delete(request.deviceId);
        this.deps.windows.close(request.deviceId);
      }
    } else {
      const revokeAtRelay = this.deps.prepareRelayRevocation?.() ?? null;
      try {
        await this.removeController(request.deviceId, { cutOffFirst: true });
      } finally {
        revokeAtRelay?.(request.deviceId).catch((error: unknown) => {
          this.deps.log?.(
            'Remote control could not revoke a forgotten controller at the relay',
            error,
          );
        });
      }
    }
    await this.reconcile();
    return this.snapshot();
  }

  private async removeController(
    deviceId: string,
    options: { cutOffFirst: boolean },
  ): Promise<void> {
    const removed = this.deps.store
      .peek()
      ?.pairedControllers.find(
        (controller) => controller.deviceId === deviceId,
      );
    if (removed) {
      this.telemetry({
        event: 'device_remove',
        device_kind: deviceKindOrDefault(removed),
      });
    }
    this.removalCounter += 1;
    this.removalMarks.set(deviceId, this.removalCounter);
    const saving = this.deps.store.update((current) => ({
      ...current,
      pairedControllers: current.pairedControllers.filter(
        (controller) => controller.deviceId !== deviceId,
      ),
    }));
    this.revokingControllers.add(deviceId);
    if (options.cutOffFirst) {
      this.closeControllerSessions(deviceId, 'revoked', 'removed');
    }
    for (const session of Array.from(this.hostSessions)) {
      if (
        session.controllerDeviceId === deviceId ||
        session.attributedDeviceId === deviceId
      )
        session.stopAttachmentPreviews();
    }
    try {
      await saving;
    } finally {
      if (options.cutOffFirst) {
        this.closeControllerSessions(deviceId, 'revoked', 'removed');
      } else {
        setImmediate(() =>
          this.closeControllerSessions(deviceId, 'revoked', 'removed'),
        );
      }
      this.revokingControllers.delete(deviceId);
      this.scheduleBroadcast();
    }
  }

  async disconnectController(deviceId: string): Promise<RemoteControlState> {
    this.closeControllerSessions(deviceId, 'disconnected', 'disconnected');
    return this.snapshot();
  }

  private endAllControl(): void {
    for (const session of Array.from(this.hostSessions)) {
      this.endHostSession(session, 'revoked', 'disabled');
    }
    for (const entry of Array.from(this.incoming.values())) entry.cancel();
  }

  private closeControllerSessions(
    deviceId: string,
    reason: RemoteSessionEndReason,
    telemetryReason: RemoteControlSessionEndReason,
  ): void {
    for (const session of Array.from(this.hostSessions)) {
      if (
        session.controllerDeviceId === deviceId ||
        session.attributedDeviceId === deviceId
      ) {
        this.endHostSession(session, reason, telemetryReason);
      }
    }
  }

  async openPairingWindow(): Promise<RemoteControlOpenPairingWindowResult> {
    if (this.deps.signedInAccount() === null) {
      throw new Error(`${REMOTE_CONTROL_LABEL} is not available.`);
    }
    await this.refreshCaches();
    if (!this.incomingAllowed()) {
      throw new Error(
        `Turn on ${REMOTE_CONTROL_LABEL} before pairing a device.`,
      );
    }
    const generation = this.incomingEpoch;
    const identity = await this.ensureIdentity();
    const secret = randomBytes(PAIRING_SECRET_BYTES);
    const link = buildPairingLink(
      this.deps.webOrigin(),
      identity.deviceId,
      encodeBase64Url(secret),
    );
    if (!this.incomingAllowed() || generation !== this.incomingEpoch) {
      secret.fill(0);
      throw new Error(`${REMOTE_CONTROL_LABEL} was turned off.`);
    }
    this.endPairingWindow('replaced');
    this.pairingWindowConsumed = false;
    const windowMs = this.deps.pairingWindowMs ?? PAIRING_WINDOW_MS;
    const expiresAt = this.now() + windowMs;
    const timer = setTimeout(() => this.endPairingWindow('expired'), windowMs);
    timer.unref?.();
    this.pairingWindow = { secret, expiresAt, timer };
    const expiresAtIso = new Date(expiresAt).toISOString();
    this.emitPairingEvent({ type: 'window-opened', expiresAt: expiresAtIso });
    this.scheduleBroadcast();
    await this.reconcile();
    return { link, expiresAt: expiresAtIso };
  }

  async closePairingWindow(): Promise<RemoteControlState> {
    this.endPairingWindow('closed');
    return this.snapshot();
  }

  private endPairingWindow(
    reason: RemoteControlPairingWindowCloseReason,
  ): void {
    const window = this.pairingWindow;
    if (!window) return;
    this.pairingWindow = null;
    this.pairingWindowConsumed = reason === 'consumed';
    clearTimeout(window.timer);
    window.secret.fill(0);
    this.emitPairingEvent({ type: 'window-closed', reason });
    this.scheduleBroadcast();
  }

  private incomingAllowed(): boolean {
    return (
      this.disallowingIncoming === 0 &&
      this.deps.store.peek()?.allowIncoming === true
    );
  }

  private presenceKind(peerDeviceId: string): DeviceKind | null {
    const relay = this.relay;
    if (!relay) return null;
    return authenticatedPresenceKind(
      relay.peers.find((peer) => peer.deviceId === peerDeviceId),
      relay.features,
    );
  }

  private async authorizeHandshake(
    request: HandshakeAdmission,
  ): Promise<SessionGrant | null> {
    if (!this.incomingAllowed()) return null;
    const presence = this.presenceKind(request.peerDeviceId);
    if (
      presence === null &&
      this.relay?.features.includes(DEVICE_RELAY_FEATURE_DEVICE_KIND) === true
    )
      return null;
    if (request.purpose === 'pair') {
      if (request.delegation !== null) return null;
      return {
        kind: presence ?? 'desktop',
        kindAuthenticated: presence !== null,
        rootDeviceId: null,
        expiresAt: null,
      };
    }
    if (request.delegation !== null) {
      return this.authorizeDelegated(request, presence);
    }
    return this.authorizePaired(request, presence);
  }

  private async authorizePaired(
    request: HandshakeAdmission,
    presence: DeviceKind | null,
  ): Promise<SessionGrant | null> {
    const deviceId = request.peerDeviceId;
    const record = this.pairedController(deviceId, request.initiatorKey);
    if (!record || this.revokingControllers.has(deviceId)) return null;
    const decision = decidePairedKind(deviceKindOrDefault(record), presence);
    if (decision.outcome === 'deny') return null;
    if (decision.outcome === 'grant') {
      return {
        kind: decision.kind,
        kindAuthenticated: decision.authenticated,
        rootDeviceId: null,
        expiresAt: null,
      };
    }
    const narrowed = await this.narrowController(record, decision.kind);
    if (
      !narrowed ||
      !this.incomingAllowed() ||
      this.revokingControllers.has(deviceId)
    ) {
      return null;
    }
    return {
      kind: decision.kind,
      kindAuthenticated: true,
      rootDeviceId: null,
      expiresAt: null,
    };
  }

  private pairedController(
    deviceId: string,
    publicKey: string,
  ): PairedDevice | undefined {
    return this.deps.store
      .peek()
      ?.pairedControllers.find(
        (controller) =>
          controller.deviceId === deviceId &&
          controller.publicKey === publicKey,
      );
  }

  private async narrowController(
    record: PairedDevice,
    kind: Exclude<DeviceKind, 'desktop'>,
  ): Promise<boolean> {
    const resumePreview = this.pauseWebPreviewFor(record.deviceId);
    try {
      return await this.saveNarrowing(record, kind);
    } finally {
      resumePreview();
    }
  }

  private async saveNarrowing(
    record: PairedDevice,
    kind: Exclude<DeviceKind, 'desktop'>,
  ): Promise<boolean> {
    let narrowed = false;
    try {
      await this.deps.store.update((current) => {
        narrowed = false;
        const pairedControllers = current.pairedControllers.map(
          (controller) => {
            if (
              controller.deviceId !== record.deviceId ||
              controller.publicKey !== record.publicKey
            ) {
              return controller;
            }
            const pinned = deviceKindOrDefault(controller);
            if (pinned === kind) narrowed = true;
            if (pinned !== 'desktop') return controller;
            narrowed = true;
            return { ...controller, kind };
          },
        );
        return narrowed ? { ...current, pairedControllers } : current;
      });
    } catch (error) {
      this.deps.log?.(
        'Remote control could not save a narrowed pairing',
        error,
      );
      return false;
    }
    if (narrowed) {
      for (const session of Array.from(this.hostSessions)) {
        if (
          session.controllerDeviceId === record.deviceId &&
          session.kind !== kind
        ) {
          this.endHostSession(session, 'revoked', 'revoked');
        }
      }
      this.scheduleBroadcast();
    }
    return narrowed;
  }

  private hostedOrchestratorFor(client: HostedFirstPartyClient | undefined): {
    hostedOrchestrator?: {
      readsChat(entryId: string, chatId: string): Promise<boolean>;
      readProject?(entryId: string, chatId: string): Promise<string | null>;
      turnStatus(request: unknown): Promise<unknown>;
      relevance?(request: unknown): Promise<unknown>;
    };
  } {
    if (client === undefined || !isHostedMessagingFirstPartyClient(client))
      return {};
    if (client === 'slack')
      return this.deps.hostedOrchestratorReads === undefined
        ? {}
        : { hostedOrchestrator: this.deps.hostedOrchestratorReads };
    return this.deps.hostedMessagingReads === undefined
      ? {}
      : { hostedOrchestrator: this.deps.hostedMessagingReads(client) };
  }

  private authorizeDelegated(
    request: HandshakeAdmission,
    presence: DeviceKind | null,
  ): SessionGrant | null {
    const delegation = request.delegation;
    if (delegation === null || request.purpose !== 'control') return null;
    if (presence !== 'hosted') return null;
    if (!verifyHostedDelegation(delegation, request.initiatorKey, this.now())) {
      return null;
    }
    const root = this.deps.store
      .peek()
      ?.pairedControllers.find(
        (controller) =>
          controller.publicKey === delegation.rootPublicKey &&
          deviceKindOrDefault(controller) === 'hosted',
      );
    if (!root || this.revokingControllers.has(root.deviceId)) return null;
    return {
      kind: 'hosted',
      kindAuthenticated: true,
      rootDeviceId: root.deviceId,
      expiresAt: delegation.expiresAt,
      ...(delegation.firstPartyClient === undefined
        ? {}
        : { firstPartyClient: delegation.firstPartyClient }),
    };
  }

  private sessionStillAuthorized(session: SecureSession): boolean {
    const grant = session.grant;
    if (grant === null || !this.incomingAllowed()) return false;
    if (grant.rootDeviceId !== null) {
      if (grant.expiresAt === null || this.now() >= grant.expiresAt) {
        return false;
      }
      return this.hostedRootStillPaired(grant.rootDeviceId);
    }
    if (this.revokingControllers.has(session.peerDeviceId)) return false;
    const record = this.pairedController(
      session.peerDeviceId,
      session.handshake.peerPublicKey,
    );
    return record !== undefined && deviceKindOrDefault(record) === grant.kind;
  }

  private hostedRootStillPaired(rootDeviceId: string): boolean {
    if (!this.incomingAllowed() || this.revokingControllers.has(rootDeviceId))
      return false;
    return (
      this.deps.store
        .peek()
        ?.pairedControllers.some(
          (controller) =>
            controller.deviceId === rootDeviceId &&
            deviceKindOrDefault(controller) === 'hosted',
        ) === true
    );
  }

  private sessionStillServes(
    hostSession: RemoteHostSession,
    session: SecureSession,
  ): boolean {
    return (
      this.hostSessions.has(hostSession) &&
      !session.isEnding &&
      this.sessionStillAuthorized(session)
    );
  }

  private handleIncomingSession(session: SecureSession): void {
    if (session.purpose === 'pair') {
      this.handleIncomingPairing(session);
      return;
    }
    const grant = session.grant;
    if (grant === null || !this.sessionStillAuthorized(session)) {
      session.close('closed');
      return;
    }
    const attributedDeviceId = grant.rootDeviceId ?? session.peerDeviceId;
    let appAdvisor: RemoteAppAdvisorSurface | null = null;
    const webPreview =
      webPreviewControllerKind(grant.kind) && this.deps.webPreview
        ? {
            tunnelOpen: (
              ...args: Parameters<TunnelDialer['open']>
            ): ReturnType<TunnelDialer['open']> => {
              const entry = this.webPreviewDialers.get(hostSession);
              return entry
                ? entry.dialer.open(...args)
                : Promise.resolve({ ok: false, code: 'unavailable' });
            },
            webPreview: { allowed: (): boolean => this.webPreviewAllowed() },
            ...(grant.kind === 'desktop' && this.deps.webPreview.htmlFiles
              ? {
                  serveHtmlFile: (
                    controllerDeviceId: string,
                    params: PreviewHtmlFileParams,
                  ): Promise<PreviewHtmlFileResult> =>
                    this.serveHtmlFile(controllerDeviceId, params),
                }
              : {}),
            tunnelMaxStreams:
              this.webPreviewBudget(attributedDeviceId).limits.maxStreams,
          }
        : {};
    const registryRead =
      grant.kind === 'mobile'
        ? this.deps.orchestratorName?.refresh()
        : undefined;
    const holdOwner = `remote-session:${randomUUID()}`;
    const isOwnerDevice = (): boolean =>
      grant.kindAuthenticated &&
      grant.rootDeviceId === null &&
      this.relayAccountHolds();
    const hostSession = new RemoteHostSession({
      ...webPreview,
      session,
      createBridge: (surface, exactWorktreeBaseBranch): Promise<HostBridge> =>
        this.deps.createBridge(
          session.peerDeviceId,
          surface,
          exactWorktreeBaseBranch,
          (): boolean => this.sessionStillServes(hostSession, session),
          hostSession.isOneWindow,
          hostSession.readsSendRefusal,
          holdOwner,
          grant.kind === 'desktop' &&
            grant.kindAuthenticated &&
            grant.rootDeviceId === null &&
            !hostSession.isOneWindow,
          grant.kind,
          hostSession.supportsCodexPersistentEffort,
          isOwnerDevice,
        ),
      onAppAdvisorWindowState: (state): void => appAdvisor?.applyState(state),
      mainWindowPushes: this.deps.mainWindowPushes,
      uploads: this.deps.uploads,
      readFile: this.deps.readHostFile,
      storedStartPages: this.deps.storedStartPages,
      disposition: getRemoteChannelDisposition,
      kind: grant.kind,
      attributedDeviceId,
      revokeOwnPairing: (): Promise<void> =>
        this.removeController(attributedDeviceId, { cutOffFirst: false }),
      isAuthorized: (): boolean => this.sessionStillAuthorized(session),
      version: this.deps.version,
      hello: (): Pick<HelloResult, 'name' | 'platform'> => ({
        name: this.deps.deviceName(),
        platform: this.deps.platform,
      }),
      servesDecisions: (): boolean =>
        isOwnerDevice() && this.deps.phoneDecisionsEnabled?.() === true,
      orchestratorName: (): string | undefined =>
        this.deps.orchestratorName?.read(),
      ...(this.deps.chatBotIdentity
        ? { chatBotIdentity: this.deps.chatBotIdentity }
        : {}),
      ...(this.deps.botImageUrl ? { botImageUrl: this.deps.botImageUrl } : {}),
      ...(this.deps.orchestratorName
        ? { refreshBotRegistry: this.deps.orchestratorName.refresh }
        : {}),
      ...(this.deps.botImageChanges
        ? { botImageChanges: this.deps.botImageChanges }
        : {}),
      ...(this.deps.orchestratorPrimaryChatId
        ? { orchestratorPrimaryChatId: this.deps.orchestratorPrimaryChatId }
        : {}),
      ...(this.deps.customBots ? { customBots: this.deps.customBots } : {}),
      relayQueuedBytes: (): number | undefined => this.relay?.queuedBytes,
      onClose: (reason): void => {
        void this.deps.releaseRemoteHolds?.(holdOwner).catch(() => undefined);
        if (this.hostSessions.has(hostSession)) {
          const endReason =
            this.sessionEndReasons.get(hostSession) ?? 'disconnected';
          this.telemetry({
            event: 'session_end',
            device_kind: grant.kind,
            end_reason: endReason,
          });
          this.deps.log?.('Remote control session ended', {
            reason,
            endReason,
            kind: grant.kind,
          });
        }
        this.sessionEndReasons.delete(hostSession);
        this.webPreviewDialers.get(hostSession)?.dialer.close();
        this.webPreviewDialers.delete(hostSession);
        this.hostSessions.delete(hostSession);
        if (this.controllingSessions.delete(hostSession))
          this.lastControllingSessionEndedAt = performance.now();
        if (
          !Array.from(this.hostSessions).some(
            (other) => other.controllerDeviceId === session.peerDeviceId,
          )
        )
          this.deps.webPreview?.htmlFiles?.servers.closeFor(
            session.peerDeviceId,
          );
        this.setHostWakeLock(this.hostSessions.size > 0);
        this.appAdvisorSurfaces.delete(hostSession);
        const expiry = this.sessionExpiries.get(hostSession);
        if (expiry) clearTimeout(expiry.timer);
        this.sessionExpiries.delete(hostSession);
        this.scheduleBroadcast();
      },
      onBridgeError: (error: unknown): void => {
        this.deps.log?.('Remote control bridge failed to start', error);
      },
      ...(this.deps.completeAccountProxySignIn
        ? { completeAccountProxySignIn: this.deps.completeAccountProxySignIn }
        : {}),
      ...(this.deps.completeMcpSignIn
        ? { completeMcpSignIn: this.deps.completeMcpSignIn }
        : {}),
      ...(this.deps.core ? { core: this.deps.core } : {}),
      ...(this.deps.secretRequests
        ? { secretRequests: this.deps.secretRequests }
        : {}),
      ...(grant.kind === 'hosted'
        ? {
            hostedChat: (request: unknown): Promise<unknown> =>
              this.dispatchHostedChat(
                request,
                attributedDeviceId,
                session.peerDeviceId,
                grant.firstPartyClient,
                (): boolean => this.sessionStillServes(hostSession, session),
              ),
            ...(grant.firstPartyClient === undefined
              ? {}
              : {
                  hostedProfile: { firstPartyClient: grant.firstPartyClient },
                }),
            ...this.hostedOrchestratorFor(grant.firstPartyClient),
            ...(grant.firstPartyClient === 'webhook-workflow' &&
            this.deps.serveWorkflowWebhookCall !== undefined
              ? { hostedWorkflowWebhooks: this.deps.serveWorkflowWebhookCall }
              : {}),
            ...(grant.firstPartyClient === 'bot-triggers' &&
            this.deps.serveBotTriggerDelivery !== undefined
              ? { hostedBotTriggers: this.deps.serveBotTriggerDelivery }
              : {}),
          }
        : {}),
    });
    if (hostSession.rpc.isClosed) return;
    this.hostSessions.add(hostSession);
    if (
      grant.firstPartyClient === undefined ||
      !DELIVERY_ONLY_CLIENTS.has(grant.firstPartyClient)
    )
      this.controllingSessions.add(hostSession);
    void registryRead?.then(
      () => hostSession.cueBotIdentities(),
      () => undefined,
    );
    if (webPreviewControllerKind(grant.kind) && this.deps.webPreview) {
      const create = (): TunnelDialer =>
        new TunnelDialer({
          kind: grant.kind,
          isAuthorized: (): boolean =>
            !this.webPreviewPaused.has(session.peerDeviceId) &&
            this.sessionStillAuthorized(session),
          allowed: (): boolean => this.webPreviewAllowed(),
          budget: this.webPreviewBudget(attributedDeviceId),
          htmlServerPort: (port): 'own' | 'other' | null => {
            const servers = this.deps.webPreview?.htmlFiles?.servers;
            if (!servers?.isServerPort(port)) return null;
            return servers.ownsPort(session.peerDeviceId, port)
              ? 'own'
              : 'other';
          },
          deps: {
            ...MAIN_TUNNEL_LISTENERS,
            log: (message, fields): void => this.deps.log?.(message, fields),
          },
        });
      this.webPreviewDialers.set(hostSession, { dialer: create(), create });
    }
    this.setHostWakeLock(true);
    this.telemetry({
      event: 'session_start',
      device_kind: grant.kind,
      is_delegated: grant.rootDeviceId !== null,
    });
    if (grant.expiresAt !== null) {
      const timer = setTimeout(
        () => {
          if (!this.sessionEndReasons.has(hostSession)) {
            this.sessionEndReasons.set(hostSession, 'expired');
          }
          hostSession.close('revoked');
        },
        Math.max(0, grant.expiresAt - this.now()),
      );
      timer.unref?.();
      this.sessionExpiries.set(hostSession, {
        expiresAt: grant.expiresAt,
        timer,
      });
    }
    appAdvisor = this.deps.createAppAdvisorSurface?.(hostSession) ?? null;
    if (appAdvisor) this.appAdvisorSurfaces.set(hostSession, appAdvisor);
    this.deps.log?.('Remote control session started', {
      controllerDeviceId: session.peerDeviceId,
      kind: grant.kind,
      delegated: grant.rootDeviceId !== null,
    });
    this.scheduleBroadcast();
  }

  private dispatchHostedChat(
    request: unknown,
    rootDeviceId: string,
    sessionDeviceId: string,
    firstPartyClient: HostedFirstPartyClient | undefined,
    canCommit: () => boolean,
  ): Promise<unknown> {
    const dispatch = this.deps.dispatchHostedChatCommand;
    const root = this.deps.store
      .peek()
      ?.pairedControllers.find(
        (controller) =>
          controller.deviceId === rootDeviceId &&
          deviceKindOrDefault(controller) === 'hosted',
      );
    const sender =
      root === undefined
        ? null
        : hostedAgentSender({
            rootDeviceId,
            rootName: root.name,
            accountUserId: accountUserIdFrom(this.deps.signedInAccount()),
            ...(firstPartyClient === undefined ? {} : { firstPartyClient }),
          });
    if (!dispatch || sender === null) {
      return Promise.reject(
        new RemoteChannelUnavailableError(IPC_CHANNELS.chatCommand),
      );
    }
    const attribution = {
      sender,
      rootDeviceId,
      sessionDeviceId,
      ...(firstPartyClient === undefined ? {} : { firstPartyClient }),
    };
    this.agentRoots.set(sender.connectionId, rootDeviceId);
    if (
      firstPartyClient === undefined ||
      !isHostedMessagingFirstPartyClient(firstPartyClient)
    )
      return dispatch(request, { ...attribution, canCommit });
    let admitted = false;
    const rowCheck = (): boolean =>
      admitted ? this.hostedRootStillPaired(rootDeviceId) : canCommit();
    return dispatch(request, { ...attribution, canCommit: rowCheck }).then(
      (result) => {
        admitted = true;
        return result;
      },
    );
  }

  appAdvisorSurfaceForController(
    deviceId: string,
  ): RemoteAppAdvisorSurface | null {
    const session = this.hostSessionForController(deviceId);
    return session ? (this.appAdvisorSurfaces.get(session) ?? null) : null;
  }

  hostSessionForBridge(sender: { id: number }): RemoteHostSession | null {
    for (const session of Array.from(this.hostSessions)) {
      if (!session.servesControllerWindows) continue;
      for (const surface of REMOTE_SURFACES) {
        const window = session.bridgeWindow(surface);
        if (
          window &&
          !window.isDestroyed() &&
          window.webContents.id === sender.id
        ) {
          return session;
        }
      }
    }
    return null;
  }

  appAdvisorSurfaceForBridge(sender: {
    id: number;
  }): RemoteAppAdvisorSurface | null {
    const session = this.hostSessionForBridge(sender);
    return session ? (this.appAdvisorSurfaces.get(session) ?? null) : null;
  }

  hostSessionForController(deviceId: string): RemoteHostSession | null {
    for (const session of Array.from(this.hostSessions)) {
      if (
        session.controllerDeviceId === deviceId &&
        session.servesControllerWindows
      )
        return session;
    }
    return null;
  }

  private pairingAdmission(): PairingAdmission {
    return {
      incomingEpoch: this.incomingEpoch,
      removalMark: this.removalCounter,
    };
  }

  private pairingStillAdmissible(
    deviceId: string,
    admission: PairingAdmission,
  ): boolean {
    return (
      this.incomingAllowed() &&
      admission.incomingEpoch === this.incomingEpoch &&
      (this.removalMarks.get(deviceId) ?? 0) <= admission.removalMark
    );
  }

  private async persistController(
    session: SecureSession,
    rpc: RpcPeer,
    request: PairRequestParams,
    kind: DeviceKind,
    admission: PairingAdmission,
  ): Promise<boolean> {
    let persisted = false;
    await this.deps.store.update((current) => {
      persisted = false;
      if (
        rpc.isClosed ||
        !current.allowIncoming ||
        !this.pairingStillAdmissible(session.peerDeviceId, admission)
      ) {
        return current;
      }
      persisted = true;
      return {
        ...current,
        pairedControllers: upsertPairedDevice(current.pairedControllers, {
          deviceId: session.peerDeviceId,
          name: request.name,
          platform: request.platform,
          kind,
          publicKey: session.handshake.peerPublicKey,
          pairedAt: new Date(this.now()).toISOString(),
        }),
      };
    });
    return persisted && !rpc.isClosed;
  }

  private pairWithProof(
    session: SecureSession,
    rpc: RpcPeer,
    request: PairRequestParams,
    proof: string,
    grant: SessionGrant,
    admission: PairingAdmission,
  ): Promise<ProofOutcome> {
    const run = this.proofChain.then(() =>
      this.consumeProofAndPin(session, rpc, request, proof, grant, admission),
    );
    this.proofChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async consumeProofAndPin(
    session: SecureSession,
    rpc: RpcPeer,
    request: PairRequestParams,
    proof: string,
    grant: SessionGrant,
    admission: PairingAdmission,
  ): Promise<ProofOutcome> {
    if (!grant.kindAuthenticated || !kindMayPairByProof(grant.kind)) {
      return { approved: false, reason: 'denied' };
    }
    if (
      rpc.isClosed ||
      !this.pairingStillAdmissible(session.peerDeviceId, admission)
    ) {
      return { approved: false, reason: 'cancelled' };
    }
    const window = this.pairingWindow;
    if (!window || this.now() >= window.expiresAt) {
      return {
        approved: false,
        reason: this.pairingWindowConsumed ? 'proof_consumed' : 'expired',
      };
    }
    if (
      !pairingProofMatches(
        proof,
        window.secret,
        session.handshake.transcriptHash,
      )
    ) {
      return { approved: false, reason: 'proof_invalid' };
    }
    this.endPairingWindow('consumed');
    try {
      const persisted = await this.persistController(
        session,
        rpc,
        request,
        grant.kind,
        admission,
      );
      return persisted
        ? { approved: true }
        : { approved: false, reason: 'cancelled' };
    } catch (error) {
      this.deps.log?.('Remote control could not save a link pairing', error);
      return { approved: false, reason: 'persist_failed' };
    }
  }

  private handleIncomingPairing(session: SecureSession): void {
    const grant = session.grant;
    if (grant === null) {
      session.close('closed');
      return;
    }
    const admission = this.pairingAdmission();
    const pairingId = randomUUID();
    let requested = false;
    const rpc = new RpcPeer(session, {
      onEvent: (): void => undefined,
      onRequest: async (method: string, params: unknown): Promise<unknown> => {
        if (method === REMOTE_METHODS.hello) {
          HelloParamsSchema.parse(params);
          const hello: HelloResult = {
            name: this.deps.deviceName(),
            platform: this.deps.platform,
            appVersion: this.deps.version.appVersion,
            version: this.deps.version,
            features: { ...HOST_FEATURES },
          };
          return hello;
        }
        if (method !== REMOTE_METHODS.pairRequest) {
          throw new Error(`Unknown remote method ${method}.`);
        }
        if (requested) {
          throw new Error('This connection already asked to pair.');
        }
        requested = true;
        const request = PairRequestParamsSchema.parse(params);
        const answer = (approved: boolean): PairRequestResult => ({
          approved,
          name: this.deps.deviceName(),
          platform: this.deps.platform,
        });
        if (request.proof !== undefined) {
          const outcome = await this.pairWithProof(
            session,
            rpc,
            request,
            request.proof,
            grant,
            admission,
          );
          if (outcome.approved) {
            this.telemetry({
              event: 'device_add',
              device_kind: grant.kind,
              pair_method: 'link',
            });
            this.emitPairingEvent({
              type: 'paired',
              deviceId: session.peerDeviceId,
              name: request.name,
              kind: grant.kind,
              method: 'link',
            });
            this.scheduleBroadcast();
          } else {
            this.telemetry({
              event: 'pairing_fail',
              device_kind: grant.kind,
              pair_method: 'link',
              failure_reason: outcome.reason,
            });
          }
          return answer(outcome.approved);
        }
        const approved = await this.askToPair(
          session,
          rpc,
          request,
          grant,
          admission,
          pairingId,
        );
        return answer(approved);
      },
    });
  }

  private async askToPair(
    session: SecureSession,
    rpc: RpcPeer,
    request: PairRequestParams,
    grant: SessionGrant,
    admission: PairingAdmission,
    pairingId: string,
  ): Promise<boolean> {
    if (this.takeExpectedPairing(session, grant)) {
      return this.approveExpectedPairing(
        session,
        rpc,
        request,
        grant,
        admission,
      );
    }
    const telemetry = beginPairingTelemetry(this.deps.recordPairing, {
      pairing_kind: 'computer_incoming',
      pairing_entry: 'incoming_prompt',
      peer_platform: request.platform,
    });
    let decisionOutcome: PairingTelemetryOutcome = 'declined';
    let requestOutcome: RemoteControlPairingRequestOutcome = 'declined';
    let stopWatchingClose = (): void => undefined;
    const view: RemoteIncomingPairing = {
      pairingId,
      deviceId: session.peerDeviceId,
      name: request.name,
      platform: request.platform,
      kind: grant.kind,
      code: session.handshake.shortAuthenticationString,
    };
    const approved = await new Promise<boolean>((resolve) => {
      let settled = false;
      const settle = (
        approve: boolean,
        outcome: PairingTelemetryOutcome,
        ended: RemoteControlPairingRequestOutcome,
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        decisionOutcome = outcome;
        requestOutcome = ended;
        resolve(approve);
      };
      const timer = setTimeout(() => {
        settle(false, 'timed_out', 'timed-out');
      }, PAIRING_DECISION_TIMEOUT_MS);
      this.incoming.set(pairingId, {
        view,
        publicKey: session.handshake.peerPublicKey,
        cancel: () => {
          settle(false, 'failed', 'cancelled');
        },
        decide: (approve) => {
          settle(approve, 'declined', approve ? 'approved' : 'declined');
        },
      });
      stopWatchingClose = rpc.onClose(() => {
        settle(false, 'failed', 'cancelled');
      });
      this.emitPairingEvent({ type: 'request', pairing: { ...view } });
      this.scheduleBroadcast();
    });
    stopWatchingClose();
    this.incoming.delete(pairingId);
    this.scheduleBroadcast();
    const fail = (failure_reason: RemoteControlPairingFailureReason): void =>
      this.telemetry({
        event: 'pairing_fail',
        device_kind: grant.kind,
        pair_method: 'code',
        failure_reason,
      });
    if (approved && !rpc.isClosed) {
      let persisted = false;
      try {
        persisted = await this.persistController(
          session,
          rpc,
          request,
          grant.kind,
          admission,
        );
      } catch (error) {
        telemetry?.end('failed');
        fail('persist_failed');
        this.emitPairingEvent({
          type: 'request-ended',
          pairingId,
          outcome: 'failed',
        });
        throw error;
      }
      telemetry?.end(persisted ? 'approved' : 'failed');
      this.emitPairingEvent({
        type: 'request-ended',
        pairingId,
        outcome: persisted ? 'approved' : 'failed',
      });
      if (persisted) {
        this.telemetry({
          event: 'device_add',
          device_kind: grant.kind,
          pair_method: 'code',
        });
        this.emitPairingEvent({
          type: 'paired',
          deviceId: session.peerDeviceId,
          name: request.name,
          kind: grant.kind,
          method: 'code',
        });
      } else {
        fail('cancelled');
      }
      return persisted;
    }
    telemetry?.end(approved ? 'failed' : decisionOutcome);
    const ended: RemoteControlPairingRequestOutcome = approved
      ? 'failed'
      : requestOutcome;
    fail(pairingFailureFor(ended));
    this.emitPairingEvent({ type: 'request-ended', pairingId, outcome: ended });
    return false;
  }

  armExpectedPairing(controllerDeviceId: string): { clear(): void } | null {
    const account = this.deps.signedInAccount();
    if (account === null || controllerDeviceId.length === 0) return null;
    this.clearExpectedPairing();
    const ttlMs = this.deps.expectedPairingMs ?? EXPECTED_PAIRING_MS;
    const timer = setTimeout(() => {
      if (this.expectedPairing === armed) this.clearExpectedPairing();
    }, ttlMs);
    timer.unref?.();
    const armed: ExpectedPairing = {
      account,
      controllerDeviceId,
      expiresAt: this.now() + ttlMs,
      timer,
    };
    this.expectedPairing = armed;
    return {
      clear: (): void => {
        if (this.expectedPairing === armed) this.clearExpectedPairing();
      },
    };
  }

  private clearExpectedPairing(): void {
    const armed = this.expectedPairing;
    if (!armed) return;
    clearTimeout(armed.timer);
    this.expectedPairing = null;
  }

  private takeExpectedPairing(
    session: SecureSession,
    grant: SessionGrant,
  ): boolean {
    const armed = this.expectedPairing;
    if (!armed || session.peerDeviceId !== armed.controllerDeviceId) {
      return false;
    }
    this.clearExpectedPairing();
    return (
      this.now() < armed.expiresAt &&
      armed.account === this.deps.signedInAccount() &&
      grant.kindAuthenticated &&
      grant.kind === 'hosted' &&
      this.incomingAllowed()
    );
  }

  private async approveExpectedPairing(
    session: SecureSession,
    rpc: RpcPeer,
    request: PairRequestParams,
    grant: SessionGrant,
    admission: PairingAdmission,
  ): Promise<boolean> {
    let persisted = false;
    try {
      persisted =
        !rpc.isClosed &&
        (await this.persistController(
          session,
          rpc,
          request,
          grant.kind,
          admission,
        ));
    } catch (error) {
      this.telemetry({
        event: 'pairing_fail',
        device_kind: grant.kind,
        pair_method: 'expected',
        failure_reason: 'persist_failed',
      });
      throw error;
    }
    if (!persisted) {
      this.telemetry({
        event: 'pairing_fail',
        device_kind: grant.kind,
        pair_method: 'expected',
        failure_reason: 'cancelled',
      });
      return false;
    }
    this.telemetry({
      event: 'device_add',
      device_kind: grant.kind,
      pair_method: 'expected',
    });
    this.emitPairingEvent({
      type: 'paired',
      deviceId: session.peerDeviceId,
      name: request.name,
      kind: grant.kind,
      method: 'expected',
    });
    this.scheduleBroadcast();
    return true;
  }

  async thisRelayDeviceId(): Promise<string> {
    return (await this.ensureIdentity()).deviceId;
  }

  async liveShareViewerIdentity(): Promise<{
    identity: DeviceKeyPair;
    deviceInfo: () => DeviceRelayDeviceInfo;
  }> {
    const identity = await this.ensureIdentity();
    return { identity, deviceInfo: () => this.deviceInfo() };
  }

  hasHostedController(): boolean {
    return (
      this.deps.store
        .peek()
        ?.pairedControllers.some(
          (controller) => deviceKindOrDefault(controller) === 'hosted',
        ) ?? false
    );
  }

  async waitUntilAcceptingRemoteControl(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const deadline = this.now() + Math.max(0, timeoutMs);
    for (;;) {
      if (
        this.relay !== null &&
        this.relayStatus === 'connected' &&
        this.incomingAllowed()
      ) {
        return true;
      }
      if (this.disposed || signal?.aborted || this.now() >= deadline) {
        return false;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ACCEPTING_POLL_MS);
        timer.unref?.();
      });
    }
  }

  async respondToPairing(
    request: RemoteControlRespondToPairingRequest,
  ): Promise<RemoteControlState> {
    this.incoming.get(request.pairingId)?.decide(request.approve);
    return this.snapshot();
  }

  async startPairing(deviceId: string): Promise<RemoteControlState> {
    this.cancelOutgoing();
    const peer = this.relay?.peers.find((entry) => entry.deviceId === deviceId);
    const sessions = this.sessions;
    if (!peer || !sessions) {
      throw new Error('That computer is not online.');
    }
    const entry: OutgoingPairingEntry = {
      view: {
        deviceId,
        name: peer.name,
        platform: peer.platform,
        status: 'connecting',
        code: null,
        error: null,
      },
      rpc: null,
      cancelled: false,
      committed: false,
    };
    entry.telemetry = beginPairingTelemetry(this.deps.recordPairing, {
      pairing_kind: 'computer_outgoing',
      pairing_entry: 'pair_computer_dialog',
      peer_platform: peer.platform,
    });
    this.outgoing = entry;
    this.scheduleBroadcast();
    void this.runOutgoingPairing(entry, sessions);
    return this.snapshot();
  }

  private async runOutgoingPairing(
    entry: OutgoingPairingEntry,
    sessions: RemoteSessionManager,
  ): Promise<void> {
    const update = (patch: Partial<RemoteOutgoingPairing>): void => {
      if (this.outgoing !== entry) return;
      entry.view = { ...entry.view, ...patch };
      this.scheduleBroadcast();
    };
    try {
      const session = await sessions.connect({
        peerDeviceId: entry.view.deviceId,
        purpose: 'pair',
        pinnedPeerPublicKey: null,
      });
      if (entry.cancelled) {
        session.close('closed');
        return;
      }
      const rpc = new RpcPeer(session, {
        onEvent: (): void => undefined,
        onRequest: (): Promise<unknown> =>
          Promise.reject(new Error('Not supported.')),
      });
      entry.rpc = rpc;
      update({
        status: 'awaiting-approval',
        code: session.handshake.shortAuthenticationString,
      });
      const result = PairRequestResultSchema.parse(
        await rpc.request(
          REMOTE_METHODS.pairRequest,
          { name: this.deps.deviceName(), platform: this.deps.platform },
          { timeoutMs: PAIRING_DECISION_TIMEOUT_MS + 10_000 },
        ),
      );
      rpc.close('closed');
      if (!result.approved) {
        entry.telemetry?.end('rejected');
        update({ status: 'rejected' });
        return;
      }
      if (entry.cancelled) return;
      entry.committed = true;
      await this.deps.store.update((current) => ({
        ...current,
        pairedHosts: upsertPairedDevice(current.pairedHosts, {
          deviceId: session.peerDeviceId,
          name: result.name,
          platform: result.platform,
          publicKey: session.handshake.peerPublicKey,
          pairedAt: new Date(this.now()).toISOString(),
        }),
      }));
      entry.telemetry?.end('approved');
      update({ status: 'approved', name: result.name });
    } catch (error) {
      if (entry.cancelled) return;
      entry.telemetry?.end('failed');
      update({
        status: 'failed',
        error:
          error instanceof Error ? error.message : 'Pairing did not finish.',
      });
    } finally {
      await this.reconcile();
    }
  }

  private cancelOutgoing(): void {
    const entry = this.outgoing;
    if (!entry) return;
    if (entry.committed) {
      if (entry.view.status !== 'awaiting-approval') this.outgoing = null;
      return;
    }
    entry.telemetry?.end('cancelled');
    entry.cancelled = true;
    entry.rpc?.close('closed');
    this.outgoing = null;
  }

  async cancelPairing(): Promise<RemoteControlState> {
    this.cancelOutgoing();
    await this.reconcile();
    return this.snapshot();
  }

  async openMachine(deviceId: string | null): Promise<void> {
    if (deviceId === null) {
      this.deps.windows.focusLocal();
      return;
    }
    const settings = await this.deps.store.read();
    const host = settings.pairedHosts.find(
      (entry) => entry.deviceId === deviceId,
    );
    if (!host) throw new Error('That computer is not paired.');
    this.connectionFor(host).keepConnected();
    this.deps.windows.open(host);
    this.scheduleBroadcast();
  }

  async updateHost(request: RemoteControlUpdateHostRequest): Promise<void> {
    await this.connectionForDevice(request.deviceId).updateHost(request.action);
    this.scheduleBroadcast();
  }

  openWebPreview(deviceId: string): Promise<string> {
    if (!this.webPreviews)
      return Promise.reject(
        classifyError(
          new Error('Web preview is not available.'),
          'external.state_changed',
        ),
      );
    return this.webPreviews.open(deviceId);
  }

  trustWebPreviewCertificate(
    deviceId: string,
    key: string,
    session: object,
  ): Promise<WebPreviewTrustOutcome> {
    if (!this.webPreviews) return Promise.resolve('unavailable');
    return this.webPreviews.trust(deviceId, key, session);
  }

  webPreviewSession(deviceId: string): object | null {
    return this.webPreviews?.session(deviceId) ?? null;
  }

  webPreviewAvailable(deviceId: string): boolean {
    return this.webPreviews?.available(deviceId) ?? false;
  }

  onWebPreviewClosed(listener: (deviceId: string) => void): () => void {
    return this.webPreviews?.onClosed(listener) ?? ((): void => undefined);
  }

  onWebPreviewSessionLost(listener: (deviceId: string) => void): () => void {
    return this.webPreviews?.onSessionLost(listener) ?? ((): void => undefined);
  }

  releaseMachine(deviceId: string): void {
    this.connections.get(deviceId)?.release();
    this.connections.delete(deviceId);
    this.scheduleBroadcast();
  }

  private connectionFor(host: PairedDevice): RemoteHostConnection {
    const existing = this.connections.get(host.deviceId);
    if (existing) return existing;
    const signIns =
      this.deps.createAccountProxySignIns?.({
        forward: (callback): Promise<void> =>
          connection.sendAccountProxySignInCallback(callback),
      }) ?? null;
    const mcpSignIns =
      this.deps.createMcpSignIns?.({
        forward: (callback): Promise<McpSignInCallbackResult> =>
          connection.sendMcpSignInCallback(callback),
      }) ?? null;
    const connection: RemoteHostConnection = new RemoteHostConnection({
      version: this.deps.version,
      ...(this.deps.release ? { release: this.deps.release } : {}),
      ...(this.deps.log ? { log: this.deps.log } : {}),
      connect: (): Promise<SecureSession> => this.connectControl(host),
      onPush: (channel, args, surface) =>
        this.deps.windows.deliverPush(host.deviceId, channel, args, surface),
      onAppAdvisorWindow: (params) =>
        this.deps.windows.appAdvisorWindow(host.deviceId, params),
      onDialogOpen: (params): Promise<DialogOpenResult> =>
        this.deps.windows.showDialog(
          host.deviceId,
          params,
          (fileName, bytes): Promise<string> =>
            connection.upload(fileName, bytes),
        ),
      onStatusChange: () => this.scheduleBroadcast(),
      onReconnected: () => this.deps.windows.reload(host.deviceId),
      ...(signIns
        ? {
            onAccountProxySignInOpen: (params): Promise<void> =>
              signIns.open(params),
            onAccountProxySignInEnded: (state: string): void =>
              signIns.end(state),
          }
        : {}),
      ...(mcpSignIns
        ? {
            onMcpSignInOpen: (params): Promise<void> => mcpSignIns.open(params),
            onMcpSignInEnded: (state: string): void => mcpSignIns.end(state),
          }
        : {}),
      onSessionEnded: (reason): void => {
        signIns?.closeAll();
        mcpSignIns?.closeAll();
        this.deps.windows.endSession?.(host.deviceId);
        if (reason === 'released') this.webPreviews?.close(host.deviceId);
        this.deps.log?.('Remote control host connection ended', { reason });
      },
      ...(this.webPreviews && this.deps.webPreview
        ? {
            webPreview: (): boolean =>
              this.deps.webPreview?.flag.isEnabled() === true,
            onTunnelsChange: (): void =>
              this.webPreviews?.update(host.deviceId),
          }
        : {}),
    });
    this.connections.set(host.deviceId, connection);
    return connection;
  }

  private connectControl(host: {
    deviceId: string;
    publicKey: string;
  }): Promise<SecureSession> {
    const sessions = this.sessions;
    if (!sessions) {
      return Promise.reject(
        classifyError(
          new Error('Remote control is turned off.'),
          'external.state_changed',
        ),
      );
    }
    return sessions.connect({
      peerDeviceId: host.deviceId,
      purpose: 'control',
      pinnedPeerPublicKey: host.publicKey,
    });
  }

  async holdComputer(
    deviceId: string,
    options?: { joinOnly?: boolean },
  ): Promise<PairedComputerHold> {
    this.assertCanHold();
    await this.deps.store.read();
    const host = this.unpairingHosts.has(deviceId)
      ? undefined
      : this.deps.store
          .peek()
          ?.pairedHosts.find((entry) => entry.deviceId === deviceId);
    if (!host) {
      throw classifyError(
        new Error('That computer is not paired.'),
        'external.state_changed',
      );
    }
    this.assertCanHold();
    return this.windowless.hold(host, options);
  }

  private assertCanHold(): void {
    if (this.disposed || !this.sessions) {
      throw classifyError(
        new Error('Remote control is turned off.'),
        'external.state_changed',
      );
    }
  }

  invokeComputer(
    deviceId: string,
    channel: string,
    args: unknown[],
    stillWanted?: () => boolean,
  ): Promise<unknown> {
    return this.windowless.invoke(
      deviceId,
      channel,
      args,
      () => this.relayAccountHolds() && (stillWanted?.() ?? true),
    );
  }

  private relayAccountHolds(): boolean {
    if (this.relay === null || this.relayAccount === null) return false;
    return this.signedInAccountKeys().some(
      (key) => key === this.relayAccount || this.relayAccountKeys.has(key),
    );
  }

  updateComputer(
    deviceId: string,
    action: PairedComputerUpdateAction,
    allowed?: HostUpdateAllowed,
  ): Promise<void> {
    return this.windowless.updateComputer(deviceId, action, allowed);
  }

  onComputerEvent(listener: PairedComputerListener): () => void {
    return this.windowless.addListener(listener);
  }

  closeWindowlessConnections(): void {
    this.windowless.closeAll();
  }

  setWindowlessSession(policy: WindowlessSessionPolicy | null): void {
    this.windowless.setPolicy(policy);
  }

  computerState(deviceId: string): PairedComputerState {
    const paired =
      !this.unpairingHosts.has(deviceId) &&
      (this.deps.store
        .peek()
        ?.pairedHosts.some((host) => host.deviceId === deviceId) ??
        false);
    const peer = this.relay?.peers.find((entry) => entry.deviceId === deviceId);
    return pairedComputerState({
      oneWindowOn: this.windowless.enabled,
      remoteControlOn:
        !this.disposed && !this.stoppingRelay && this.sessions !== null,
      paired,
      online:
        (peer !== undefined && peer.acceptsRemoteControl) ||
        this.inPresenceGrace(deviceId),
      connection: this.windowless.connectionState(deviceId),
      local: this.deps.version,
    });
  }

  private connectionForDevice(deviceId: string): RemoteHostConnection {
    const connection = this.connections.get(deviceId);
    if (!connection) {
      throw classifyError(
        new Error('This window is not connected to another computer.'),
        'external.state_changed',
      );
    }
    return connection;
  }

  reportAppAdvisorWindowState(
    deviceId: string,
    state: AppAdvisorWindowStateParams,
  ): void {
    this.connections.get(deviceId)?.reportAppAdvisorWindowState(state);
  }

  invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    surface: RemoteSurface = 'main',
  ): Promise<unknown> {
    if (channel === IPC_CHANNELS.fileOpenExternal) {
      return this.openFileLocally(deviceId, args, surface);
    }
    if (getRemoteChannelDisposition(channel) !== 'tunnel') {
      return Promise.reject(
        classifyError(
          new RemoteChannelUnavailableError(channel),
          'external.state_changed',
        ),
      );
    }
    return this.connectionForDevice(deviceId).invoke(channel, args, surface);
  }

  private async openFileLocally(
    deviceId: string,
    args: unknown[],
    surface: RemoteSurface,
  ): Promise<void> {
    const target = parseFileOpenTarget(args);
    const session = await this.connectionForDevice(deviceId).pinSession();
    if (await this.openHtmlFileInPreview(deviceId, target, surface, session))
      return;
    let path: string;
    try {
      path = await copyRemoteFile({
        deviceId,
        target,
        read: (params) => session.readFile(params),
        store: this.deps.openedFiles,
        ...(this.deps.fileReadChunkBytes === undefined
          ? {}
          : { chunkBytes: this.deps.fileReadChunkBytes }),
      });
    } catch (error) {
      if (!isUnknownRemoteMethodError(error, REMOTE_METHODS.fileRead)) {
        throw error;
      }
      path = await this.copyRemotePreviewImage(
        deviceId,
        session,
        target.absolutePath,
      );
    }
    try {
      assertSafeToOpen(basename(path));
      await this.deps.markDownloaded(path);
      if (!session.active) {
        throw new Error(
          `Couldn't open ${basename(path)} because the other computer disconnected.`,
        );
      }
    } catch (error) {
      await this.deps.openedFiles.remove(path);
      throw error;
    }
    await this.deps.openLocalFile(path);
  }

  private async openHtmlFileInPreview(
    deviceId: string,
    target: RemoteFileTarget,
    surface: RemoteSurface,
    session: PinnedHostSession,
  ): Promise<boolean> {
    const openPreviewTab = this.deps.openPreviewTab;
    const { absolutePath, projectId, worktreeId } = target;
    if (
      !openPreviewTab ||
      surface !== 'main' ||
      projectId === undefined ||
      worktreeId === undefined ||
      !isServableHtmlFile(absolutePath) ||
      !this.webPreviewAvailable(deviceId)
    )
      return false;
    let served: PreviewHtmlFileResult;
    try {
      served = await session.serveHtmlFile({
        absolutePath,
        projectId,
        worktreeId,
      });
    } catch (error) {
      if (!session.active) throw error;
      this.deps.log?.('An HTML file opens as a copy', {
        reason: isUnknownRemoteMethodError(
          error,
          REMOTE_METHODS.previewHtmlFile,
        )
          ? 'unsupported'
          : 'refused',
      });
      return false;
    }
    await openPreviewTab(
      deviceId,
      `http://${served.host}:${String(served.port)}${served.path}`,
    );
    return true;
  }

  private async copyRemotePreviewImage(
    deviceId: string,
    session: PinnedHostSession,
    absolutePath: string,
  ): Promise<string> {
    const preview = await session.invoke(IPC_CHANNELS.fileReadPreview, [
      { absolutePath },
    ]);
    const image = remoteImageForLocalOpen(preview);
    if (!image) {
      throw new RemoteChannelUnavailableError(IPC_CHANNELS.fileOpenExternal);
    }
    return this.deps.openedFiles.put(deviceId, image.fileName, image.bytes);
  }

  post(
    deviceId: string,
    channel: string,
    args: unknown[],
    surface: RemoteSurface = 'main',
  ): void {
    if (getRemoteChannelDisposition(channel) !== 'tunnel') return;
    this.connections.get(deviceId)?.post(channel, args, surface);
  }

  upload(
    deviceId: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<string> {
    return this.connectionForDevice(deviceId).upload(fileName, bytes);
  }
}
