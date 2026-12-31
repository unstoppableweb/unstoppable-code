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
import { TunnelBudget, TunnelDialer } from './host/tunnel-dialer';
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

/** The part of `RemoteAccountProxySignIns` a host connection drives. */
export interface AccountProxySignInListener {
  open(params: AccountProxySignInOpenParams): Promise<void>;
  end(state: string): void;
  closeAll(): void;
}

/** The part of `RemoteMcpSignIns` a host connection drives (CAN-7788). */
export interface McpSignInListener {
  open(params: McpSignInOpenParams): Promise<void>;
  end(state: string): void;
  closeAll(): void;
}

export interface RemoteRelayFactoryOptions {
  fetchToken: () => Promise<DeviceRelayTokenResponse>;
  deviceInfo: () => DeviceRelayDeviceInfo;
  /** What this device serves beyond relaying (`live-share`, CAN-10120). */
  features: () => readonly string[];
  onStatusChange: (status: RelayConnectionStatus, detail?: string) => void;
  onPeersChange: () => void;
  onDiagnostic: (diagnostic: RelayClientDiagnostic) => void;
}

/** See {@link RemoteControlServiceDeps.onInventorySyncSettingChanged}. */
export interface RemoteInventorySyncChange {
  cause: 'loaded' | 'set';
  allowIncoming: boolean;
  inventorySyncEnabled: boolean;
  /** The accounts whose documents still need deleting; empty for none. */
  deletePendingForUserIds: readonly string[];
}

/**
 * Live share's host side as Remote Control's relay carries it (CAN-10120).
 * Remote Control's "Allow incoming" does not gate it (D4): the relay runs
 * while this computer hosts live shares, advertises `live-share`, and hands
 * the live-share traffic to the attached transport, which shares nothing
 * with paired controllers.
 */
export interface RemoteLiveShareHosting {
  /** Whether this computer hosts live shares now. */
  hosting(): boolean;
  /** Serves live-share viewers over one relay; returns the detach. */
  attach(relay: RemoteRelay, identity: () => DeviceKeyPair): () => void;
}

export interface RemoteControlServiceDeps {
  /** Live share hosting over the same relay (CAN-10120); absent in tests. */
  liveShare?: RemoteLiveShareHosting;
  recordPairing?: PairingTelemetryRecorder;
  /** Host product events (`remote_control:*`); bounded values only. */
  recordTelemetry?: RemoteControlTelemetryRecorder;
  /** Connection diagnostics kept on this computer; bounded values only. */
  recordDiagnostic?: (diagnostic: RemoteControlDiagnostic) => void;
  store: RemoteAccessStore;
  createRelay: (options: RemoteRelayFactoryOptions) => RemoteRelay;
  fetchToken: (deviceId: string) => Promise<DeviceRelayTokenResponse>;
  /**
   * Binds a relay revocation to the account signed in now, or null when
   * there is none: the returned call has the relay close a device's open
   * connections and refuse its earlier tokens (CAN-7468). Used for a
   * forgotten controller; best effort, since the host has already ended
   * that controller's sessions.
   */
  prepareRelayRevocation?: () => ((deviceId: string) => Promise<void>) | null;
  /**
   * A stable key for the signed-in account, or null when signed out. The
   * relay and every session belong to the account they started under.
   */
  signedInAccount: () => string | null;
  /**
   * Every key the signed-in account is known by, `signedInAccount` among
   * them: its server ID and its credential digest. When the account key
   * changes form but the old key is one of these, it is the same account
   * and the relay keeps running. Absent, only `signedInAccount` counts.
   */
  signedInAccountKeys?: () => ReadonlyArray<string>;
  /**
   * Keeps the computer awake while it hosts a session, so a host does not
   * sleep under a controller. The wake-lock preference still applies.
   */
  wakeLock?: RemoteWakeLock;
  deviceName: () => string;
  /**
   * The Orchestrator's custom name for a phone's hello (CAN-10102). `read`
   * answers from the Bots registry as last read, undefined without a custom
   * name; `refresh` re-reads it when a phone's session opens, and the
   * session cues the phone to read it again once that settles (CAN-10020).
   * Absent, phones show "Orchestrator".
   */
  orchestratorName?: {
    readonly read: () => string | undefined;
    readonly refresh: () => Promise<void>;
  };
  /**
   * A chat's Bot for a phone's `chat:get-state`, and the Orchestrator's
   * avatar for its hello (CAN-10020), from the Bots registry as
   * `orchestratorName.refresh` last loaded it. Absent, phones get no Bot
   * identity and fall back to their own marks.
   */
  chatBotIdentity?: ControllerBotIdentityRead;
  /**
   * Where the cloud stores a Bot's image avatar, for that identity
   * (CAN-10020), and the changes that may move it. Absent, phones get no
   * picture.
   */
  botImageUrl?: ControllerBotImageUrlRead;
  botImageChanges?: (listener: () => void) => () => void;
  /**
   * The Orchestrator's Primary chat ID a person's send may address, null
   * while the Bots experiment is off, for a phone's `bots:list`. Absent,
   * phones read null and open a new Orchestrator chat.
   */
  orchestratorPrimaryChatId?: () => Promise<string | null>;
  /**
   * The custom Bots a phone lists (the Bots section's rule and order) and
   * their Primary chat IDs, for a phone's `bots:list`. Absent, phones list
   * the Orchestrator alone.
   */
  customBots?: ControllerCustomBotsRead;
  platform: DevicePlatform;
  /** Called when whether paired computers may update this one changes. */
  onRemoteUpdatesAllowedChange?: () => void;
  /**
   * Web preview: this computer's consent (CAN-7712), saved in its own file,
   * and the `canopy-remote-web-preview` flag (CAN-7705). Without it web
   * preview is off: hello never advertises it and no stream is dialed.
   */
  webPreview?: {
    store: RemoteWebPreviewStore;
    flag: {
      isEnabled(): boolean;
      /** Told whenever the evaluated flags change; returns the removal. */
      onChange(listener: () => void): () => void;
    };
    /**
     * Serves this computer's HTML files to the controllers that open them
     * (CAN-8743). Without it `preview.html-file` is unknown and remote
     * windows copy HTML files as before.
     */
    htmlFiles?: {
      servers: HtmlFileServers;
      /** The roots a request's file must be inside; null when it names none. */
      authorize(target: RemoteFileTarget): Promise<AuthorizedFileRoots | null>;
    };
  };
  /**
   * Previews of paired computers' local web servers, this computer being
   * the controller (CAN-8742): makes each computer's preview proxy and
   * partition. The window session offers web preview while the
   * `webPreview` flag is on; without this it never does.
   */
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
  /** This computer's version; sessions need the same protocol on both sides. */
  version: RemoteVersion;
  /**
   * This computer's release flavor and shown version, for the notice when
   * one of two paired computers needs an update.
   */
  release?: LocalRelease;
  createBridge: (
    controllerDeviceId: string,
    surface: RemoteSurface,
    exactWorktreeBaseBranch: boolean,
    /**
     * The session's authorization: a send or new chat its bridge replays
     * commits only while it holds (CAN-7872).
     */
    isAuthorized: () => boolean,
    /** Whether the session is a one-window session (CAN-7854). */
    oneWindow: boolean,
    /** Whether the controller reads `refusedSend` (CAN-8169). */
    readsSendRefusal: boolean,
    /** The session's queued-message edit hold owner, one per session (CAN-8548). */
    holdOwner: string,
    /**
     * Whether the controller is a full-control desktop, not one-window: its
     * sends keep the system instructions they carry (CAN-9188).
     */
    fullControl: boolean,
    /** The controller's kind: a browser's voice calls open quietly. */
    controllerKind: DeviceKind,
    supportsCodexPersistentEffort: boolean,
  ) => Promise<HostBridge>;
  /**
   * Releases the queued-message edit holds a closed session took
   * (CAN-8548). Absent in tests that take no holds.
   */
  releaseRemoteHolds?: (holdOwner: string) => Promise<void>;
  /**
   * The App Advisor window a controller shows for this computer, made per
   * session. Absent in tests that do not exercise App Advisor.
   */
  createAppAdvisorSurface?: (
    session: RemoteHostSession,
  ) => RemoteAppAdvisorSurface;
  mainWindowPushes: MainWindowPushSource;
  uploads: RemoteUploadStore;
  /** Serves controllers' reads of files they open in their own apps. */
  readHostFile: HostFileReader;
  /** The start pages a project stores, for controllers' writes (CAN-7082). */
  storedStartPages?: StoredStartPages;
  /** Copies of the controlled computers' files opened on this one. */
  openedFiles: RemoteUploadStore;
  /** Marks a copy the way the OS marks a download; failing refuses the open. */
  markDownloaded: (path: string) => Promise<void>;
  /** Opens a file on this computer in its default app. */
  openLocalFile: (path: string) => Promise<void>;
  /**
   * Opens `url` in a paired computer's preview dock (CAN-8744), for an HTML
   * file that computer serves (CAN-8743). Without it HTML files are copied.
   */
  openPreviewTab?: (deviceId: string, url: string) => Promise<void>;
  /** Bytes per `file.read`; tests shorten it. */
  fileReadChunkBytes?: number;
  /** Core operations served to paired controllers, whatever their protocol. */
  core?: RemoteCoreAccess;
  /**
   * The local RequestSecrets form's settlement, served to paired browser and
   * mobile controllers (`secret-request.settle`, U7).
   */
  secretRequests?: RemoteSecretRequestPort;
  /**
   * Serves a hosted agent session's `chat:command` with the attribution this
   * computer derived from the session (CAN-5985). Without it hosted sessions
   * cannot start chats, send messages or answer questions.
   */
  dispatchHostedChatCommand?: (
    request: unknown,
    attribution: HostedChatAttribution,
  ) => Promise<unknown>;
  /**
   * A Slack session's Orchestrator reads (CAN-7604): which entries' transcripts
   * it may read, and one message's turn status. Without them a Slack session
   * reads nothing in the Orchestrator.
   */
  hostedOrchestratorReads?: {
    readsChat(entryId: string, chatId: string): Promise<boolean>;
    /**
     * The project a transcript read of this chat is served from, or null to
     * refuse it (CAN-9804): a Slack chat routed to a custom Bot lives in that
     * Bot's home. The host then admits the read with this one call instead
     * of `readsChat`. Without it every read stays in the Orchestrator's
     * project.
     */
    readProject?(entryId: string, chatId: string): Promise<string | null>;
    turnStatus(request: unknown): Promise<unknown>;
    /** A Slack session's relevance check (CAN-9803). */
    relevance?(request: unknown): Promise<unknown>;
  };
  /**
   * Every later messaging channel's Orchestrator reads (CAN-9004), the same
   * reads held to that channel's own conversations entries. Without it
   * those channels' sessions read nothing in the Orchestrator. `readProject`
   * serves a chat the channel recorded in a custom Bot's own entry from that
   * Bot's home (CAN-10497), as Slack's does.
   */
  hostedMessagingReads?: (
    channel: Exclude<HostedMessagingFirstPartyClient, 'slack'>,
  ) => {
    readsChat(entryId: string, chatId: string): Promise<boolean>;
    readProject?(entryId: string, chatId: string): Promise<string | null>;
    turnStatus(request: unknown): Promise<unknown>;
  };
  /**
   * The workflow webhook binding authority's calls, served to a session
   * whose verified delegation names the `webhook-workflow` client. Without
   * it those sessions are refused every call.
   */
  serveWorkflowWebhookCall?: (
    channel: string,
    request: unknown,
  ) => Promise<unknown>;
  /**
   * Takes the cloud's Bot trigger events (CAN-10221) for a session whose
   * verified delegation names the `bot-triggers` client. Without it those
   * sessions are refused the call.
   */
  serveBotTriggerDelivery?: (request: unknown) => Promise<unknown>;
  /** Hands a controller's account proxy sign-in redirect to the proxy here. */
  completeAccountProxySignIn?: (
    controllerDeviceId: string,
    callback: AccountProxySignInCallbackParams,
  ) => Promise<void>;
  /**
   * Account proxy sign-ins a controlled computer opens in this computer's
   * browser, one set per controlled computer.
   */
  createAccountProxySignIns?: (options: {
    forward: (callback: AccountProxySignInCallbackParams) => Promise<void>;
  }) => AccountProxySignInListener;
  /**
   * Hands an MCP sign-in redirect a controller caught to the sign-in that
   * controller's session started here (CAN-7788).
   */
  completeMcpSignIn?: (
    from: { controllerDeviceId: string; session: object },
    callback: McpSignInCallbackParams,
  ) => Promise<McpSignInCallbackResult>;
  /**
   * MCP sign-ins a controlled computer opens in this computer's browser,
   * one set per controlled computer (CAN-7788).
   */
  createMcpSignIns?: (options: {
    forward: (
      callback: McpSignInCallbackParams,
    ) => Promise<McpSignInCallbackResult>;
  }) => McpSignInListener;
  windows: RemoteControlWindows;
  /**
   * The hello profile and channel list of the main process's own session
   * with a paired computer (`holdComputer`), separate from that computer's
   * window. Absent, no such session opens and every channel is refused:
   * the window's full tunnel is never offered this way. Main passes it, and
   * later `setWindowlessSession`, only while the one-window switch is on.
   */
  windowlessSession?: WindowlessSessionPolicy;
  broadcastState: (state: RemoteControlState) => void;
  /**
   * The inventory sync setting loaded or changed (CAN-5986). Main drives the
   * inventory service from it: `loaded` restores a pending delete, `set`
   * starts the opt-out or opt-in the user confirmed.
   */
  onInventorySyncSettingChanged?: (change: RemoteInventorySyncChange) => void;
  broadcastPairingEvent?: (event: RemoteControlPairingEvent) => void;
  /**
   * Reads the legacy Portal opt-in from `portal-state.json`, read-only, for the
   * one-time `allowIncoming` migration.
   */
  readLegacyPortalOptIn: () => Promise<LegacyPortalOptInRead>;
  /** The web origin pairing links open; throws when it is not configured. */
  webOrigin: () => string;
  /** How long a pairing link stays valid; tests shorten it. */
  pairingWindowMs?: number;
  /** How long a Connect Slack pairing expectation stays armed; tests shorten it. */
  expectedPairingMs?: number;
  /** Delay before retrying an opt-in migration that could not read Portal. */
  migrationRetryMs?: number;
  log?: (message: string, context?: unknown) => void;
  now?: () => number;
  /** How long a discovery request keeps the relay up; tests shorten it. */
  discoveryWindowMs?: number;
}

/** See `RemoteControlService.armExpectedPairing` (CAN-7606). */
interface ExpectedPairing {
  readonly account: string;
  readonly controllerDeviceId: string;
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** The wake-lock holders a host takes; the desktop's wake-lock service. */
export interface RemoteWakeLock {
  acquire(key: string, reason: string): void;
  release(key: string): void;
}

const DISCOVERY_WINDOW_MS = 5 * 60_000;
const PAIRING_DECISION_TIMEOUT_MS = 3 * 60_000;
const PAIRING_WINDOW_MS = 10 * 60_000;
/** How long a Connect Slack pairing expectation stays armed (CAN-7606). */
const EXPECTED_PAIRING_MS = 2 * 60_000;
/** How often a wait for relay presence re-checks it. */
const ACCEPTING_POLL_MS = 200;
const PAIRING_SECRET_BYTES = 32;
const MIGRATION_RETRY_MS = 60_000;
/** One holder for every hosted session: held while any is live. */
const HOST_WAKE_LOCK_ID = 'host';

/** What `stopRelay` was asked to stop for; the rest it fills in. */
type RelayStop = Pick<
  RemoteRelayStoppedDiagnostic,
  'cause' | 'accountFormChanged'
>;

/** `account` or `key`: how `signedInAccount` identified the account. */
function accountKeyForm(account: string): string {
  return account.slice(0, Math.max(0, account.indexOf(':')));
}

/**
 * How long a paired host stays shown online while this computer's session
 * with it is suspended, so a relay rotation or a brief drop on either side
 * passes without the host flickering offline. Presence still follows the
 * relay once the grace ends, or at once when the session closes.
 */
const HOST_PRESENCE_GRACE_MS = 10_000;

interface PairingWindow {
  /** Single-use link secret; held only in this process's memory. */
  secret: Buffer;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

/** What a pairing that may still be saved was admitted under. */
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
  /**
   * Set once the other computer approves. Approval is the decision to pair,
   * so from then on the pairing finishes even if cancelled; forgetting the
   * computer is the way to undo it.
   */
  committed: boolean;
}

/** How many accounts' key forms `inventoryAccountKeyForms` keeps. */
const INVENTORY_ACCOUNT_KEY_FORMS_LIMIT = 10;

/**
 * Credential digests kept per account, newest first. The server ID names
 * the account for good, so it is always kept; a digest names one
 * credential, and matters only for a sign-in that has not resolved its
 * server ID yet. Three covers a few re-sign-ins or key rotations, so a delete
 * queued under a recent credential still matches, while repeated sign-ins
 * can't grow the list, or an opt-out's marker, without bound.
 */
const INVENTORY_ACCOUNT_DIGESTS_LIMIT = 3;

/** A credential digest, as `signedInAccountKeys` spells it. */
function isCredentialDigest(key: string): boolean {
  return key.startsWith('key:');
}

/**
 * One account's forms, newest first: every server ID (one, in practice), its
 * newest digests, and any digest `pinned` (the pending-delete marker) still
 * lists, which stays until that delete or an opt-in drops it, so the marker
 * is always cleared under the forms it was saved with.
 */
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

/** Every remembered form of the account `signedIn` names, uncapped. */
function accountKeyForms(
  forms: ReadonlyArray<readonly string[]>,
  signedIn: readonly string[],
): string[] {
  const same = (keys: readonly string[]): boolean =>
    keys.some((key) => signedIn.includes(key));
  return [...new Set([...signedIn, ...forms.filter(same).flat()])];
}

/**
 * The key forms of each account seen signed in, newest first, reading the
 * single key an earlier build wrote as one account.
 */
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

/**
 * The key forms once `signedIn` (the signed-in account's keys, empty when
 * signed out) is seen: every remembered account sharing a key with it is
 * the same account, so their forms merge into one entry, first; the others
 * follow, up to the limit. `pending`, the pending-delete marker, pins what
 * it lists: neither cap drops a digest it lists or an account it names.
 */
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

export class RemoteControlService {
  private relay: RemoteRelay | null = null;
  private sessions: RemoteSessionManager | null = null;
  private relayAccount: string | null = null;
  /** Detaches the live-share host transport from the running relay. */
  private liveShareDetach: (() => void) | null = null;
  /** Every key `relayAccount`'s account was known by when last checked. */
  private relayAccountKeys: ReadonlySet<string> = new Set();
  private hostWakeLockHeld = false;
  /** When the current relay connection was started. */
  private relayStartedAt = 0;
  private relayStatus: RelayConnectionStatus = 'stopped';
  private relayDetail: string | null = null;
  private discoveryUntil = 0;
  private discoveryTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Each suspended session with a host, true while its presence grace runs
   * and false once its timer has ended it, until the session is active again.
   */
  private readonly presenceGrace = new WeakMap<SecureSession, boolean>();
  /** Each running grace's timer, which ends it and broadcasts. */
  private readonly presenceGraceTimers = new Map<
    SecureSession,
    ReturnType<typeof setTimeout>
  >();
  private reconcileChain: Promise<void> = Promise.resolve();
  private readonly hostSessions = new Set<RemoteHostSession>();
  private readonly appAdvisorSurfaces = new Map<
    RemoteHostSession,
    RemoteAppAdvisorSurface
  >();
  private readonly connections = new Map<string, RemoteHostConnection>();
  /** Sessions held without a window; see `holdComputer`. */
  private readonly windowless: PairedComputerConnections;
  /** Paired computers being unpaired; no windowless hold until it settles. */
  private readonly unpairingHosts = new Set<string>();
  private readonly incoming = new Map<string, IncomingPairingEntry>();
  private outgoing: OutgoingPairingEntry | null = null;
  /**
   * Revocations whose save is still queued. Refused at once, so a device
   * cannot slip back in before the settings cache catches up.
   */
  private readonly revokingControllers = new Set<string>();
  private disallowingIncoming = 0;
  /** Remote-update opt-outs still saving; a cache refresh cannot undo them. */
  private disallowingRemoteUpdates = 0;
  private settingsCache: {
    allowIncoming: boolean;
    allowRemoteUpdates: boolean;
  } = { allowIncoming: false, allowRemoteUpdates: false };
  private lastRemoteUpdatesAllowed = false;
  private lastWebPreviewAllowed = false;
  /**
   * Each desktop session's current tunnel dialer. Revoking web preview
   * closes it; a session that never carried preview gets a fresh one, so it
   * serves again once preview is allowed again.
   */
  private readonly webPreviewDialers = new Map<
    RemoteHostSession,
    { dialer: TunnelDialer; create: () => TunnelDialer }
  >();
  private readonly stopWatchingWebPreviewFlag: (() => void) | null;
  /** This computer's previews of paired computers' servers (CAN-8742). */
  private readonly webPreviews: RemoteWebPreviews | null;
  /**
   * Each paired computer's web preview limits, shared by its sessions and
   * kept across reconnects, by attributed device.
   */
  private readonly webPreviewBudgets = new Map<string, TunnelBudget>();
  /**
   * Paired computers whose pairing is being narrowed, with the number of
   * narrowings in flight: their preview opens are refused until each save
   * settles, whatever the cached pairing still says.
   */
  private readonly webPreviewPaused = new Map<string, number>();
  /** Whether the first settings read reported the inventory sync setting. */
  private inventorySyncSettingLoaded = false;
  private inventoryDeleteStatus: RemoteControlInventoryDeleteStatus = 'idle';
  /** `inventoryAccountKeyForms` as last read or written. */
  private inventoryAccountKeyFormsCache: ReadonlyArray<readonly string[]> = [];
  /** Paired controllers' names, for the update notice and status. */
  private controllerNames = new Map<string, string>();
  private pairingWindow: PairingWindow | null = null;
  /** Serializes proof verification, consumption and pinning. */
  private proofChain: Promise<unknown> = Promise.resolve();
  /** Bumped by every disable; pairings admitted before it cannot save. */
  private incomingEpoch = 0;
  /** Bumped by every explicit opt-in change; the migration yields to it. */
  private allowIncomingGeneration = 0;
  /** Removal marks per controller, so a removal beats a racing pairing. */
  private removalCounter = 0;
  private readonly removalMarks = new Map<string, number>();
  private readonly sessionExpiries = new Map<
    RemoteHostSession,
    { expiresAt: number; timer: ReturnType<typeof setTimeout> }
  >();
  private migrationRun: Promise<void> | null = null;
  /** Why each live session is being ended, for its `session_end` event. */
  private readonly sessionEndReasons = new Map<
    RemoteHostSession,
    RemoteControlSessionEndReason
  >();
  /** The last pairing window was spent by a proof (not expired or closed). */
  private pairingWindowConsumed = false;
  /**
   * The one hosted pairing this computer's own Connect Slack click expects
   * (CAN-7606): memory only, bound to the signed-in account and the
   * account's hosted root relay device, single use, two minutes.
   */
  private expectedPairing: ExpectedPairing | null = null;
  private migrationTimer: ReturnType<typeof setTimeout> | null = null;
  private identityCache: { deviceId: string; publicKey: string } | null = null;
  private broadcastScheduled = false;
  private disposed = false;
  /** The relay is stopping; its windowless sessions are closing. */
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
    this.stopWatchingWebPreviewFlag =
      webPreviewFlag?.onChange(() => {
        this.noteWebPreviewAllowed();
        this.webPreviews?.updateAll();
      }) ?? null;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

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

  /**
   * Re-evaluates whether the relay should run; call on any input change.
   * Runs one at a time, so overlapping calls never start two relays.
   */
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
    // Another account signed in: nothing set up under the old one survives.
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

  /**
   * The account key changed form (a credential digest and a server ID) for
   * the same account: keep the relay, now under the new key. Any other
   * change is another account, and `reconcileNow` stops the relay.
   */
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

  /** A finished pairing stays on screen but no longer needs the relay. */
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
    this.stopWatchingWebPreviewFlag?.();
    this.webPreviews?.closeAll();
    this.deps.webPreview?.htmlFiles?.servers.closeAll();
    this.deps.webPreview?.store.dispose();
  }

  // -------------------------------------------------------------------------
  // One-time opt-in migration
  // -------------------------------------------------------------------------

  /**
   * Folds the Portal opt-in into `allowIncoming` once:
   * `allowIncoming = allowIncoming || Portal active`, saved together with
   * `migratedOptIn` in one atomic write. When Portal state cannot be read
   * reliably the settings stay as they are and the migration retries later.
   */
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
      // An explicit choice made meanwhile wins over the Portal opt-in.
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
    // Loads the consent once; it is read from its store from then on.
    await this.deps.webPreview?.store.read();
    this.setSettingsCache({
      allowIncoming: settings.allowIncoming,
      allowRemoteUpdates: this.remoteUpdatesSetting(settings),
    });
    this.inventoryAccountKeyFormsCache = inventoryKeyForms(settings);
    if (!this.inventorySyncSettingLoaded) {
      // Reuses the read the service makes anyway, so start-up gains no file
      // read for the inventory gate or a pending delete.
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

  /**
   * This device's relay id when its key is already loaded, else null. Never
   * loads or creates the key, so callers cannot make startup touch the OS
   * keychain; the id appears once the relay has started.
   */
  loadedDeviceId(): string | null {
    return this.identityCache?.deviceId ?? null;
  }

  /**
   * This device's relay id from its saved key, or null when it has none.
   * Reads the key after a restart but never creates one (CAN-7468).
   */
  async savedDeviceId(): Promise<string | null> {
    if (this.identityCache) return this.identityCache.deviceId;
    return (await this.deps.store.savedIdentity())?.deviceId ?? null;
  }

  /**
   * Loads or creates this device's key. Deferred until remote control is
   * used, so startup never touches the OS keychain for people who don't.
   */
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
      fetchToken: () => this.deps.fetchToken(identity.deviceId),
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
        if (status === 'connected') this.retryHostConnections();
        this.scheduleBroadcast();
      },
      onPeersChange: () => {
        this.retryHostConnections();
        // A held computer that is still connecting may have gone offline.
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

  /**
   * The computer woke from sleep: its relay socket may have died silently
   * meanwhile. Reconnecting now takes every session over it through the
   * peers going offline, then online, so resumable sessions resume and the
   * rest end at once, and host windows come back without waiting for a
   * keepalive to time out.
   */
  handleSystemResume(): void {
    this.relay?.reconnectNow();
  }

  /**
   * Starts a host's presence grace when this computer's session with it
   * suspends, and ends it when the session is active again.
   */
  private handleSessionStateChange(
    session: SecureSession,
    state: SessionState,
  ): void {
    if (session.role !== 'initiator' || session.purpose !== 'control') return;
    if (state === 'active') {
      // A later suspension starts a grace of its own.
      clearTimeout(this.presenceGraceTimers.get(session));
      this.presenceGraceTimers.delete(session);
      this.presenceGrace.delete(session);
    } else if (!this.presenceGrace.has(session)) {
      this.presenceGrace.set(session, true);
      // The timer alone ends the grace: a clock read here could still fall
      // just inside it when the timer fires, leaving the host shown online.
      const timer = setTimeout(() => {
        this.presenceGraceTimers.delete(session);
        this.presenceGrace.set(session, false);
        // A held computer still reconnecting now reads offline.
        this.windowless.noteStatesChanged();
        this.scheduleBroadcast();
      }, HOST_PRESENCE_GRACE_MS);
      timer.unref?.();
      this.presenceGraceTimers.set(session, timer);
    }
    this.scheduleBroadcast();
  }

  /** Whether a host that left the relay is still shown online. */
  private inPresenceGrace(hostDeviceId: string): boolean {
    return (this.sessions?.suspendedSessions(hostDeviceId) ?? []).some(
      (session) => this.presenceGrace.get(session) === true,
    );
  }

  /** Reconnects every wanted host connection whose host is online now. */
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
    // Windows that held a paired computer hear remote-control-off, not idle.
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
    // A window left without its connection could never reconnect; close it.
    for (const [deviceId, connection] of Array.from(this.connections)) {
      connection.release();
      this.deps.windows.close(deviceId);
    }
    this.connections.clear();
    this.windowless.closeAll();
    this.endPairingWindow('disabled');
    // Sign-out, an account change, quit: the expectation never outlives the
    // relay it was armed under.
    this.clearExpectedPairing();
    for (const session of Array.from(this.hostSessions))
      session.close('shutdown');
    this.setHostWakeLock(false);
    for (const entry of Array.from(this.incoming.values())) entry.cancel();
    // A finished pairing's outcome stays on screen.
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

  /**
   * Holds the computer awake while it hosts any session: asleep, it would
   * miss the relay's pings and drop every controller.
   */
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

  private deviceInfo(): DeviceRelayDeviceInfo {
    const identity = this.identityOrThrow();
    return {
      deviceId: identity.deviceId,
      name: this.deps.deviceName(),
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

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  async getState(
    request: { discover?: boolean } = {},
  ): Promise<RemoteControlState> {
    if (request.discover) {
      const windowMs = this.deps.discoveryWindowMs ?? DISCOVERY_WINDOW_MS;
      this.discoveryUntil = this.now() + windowMs;
      // Let a relay started only for discovery stop when the window ends.
      if (this.discoveryTimer) clearTimeout(this.discoveryTimer);
      this.discoveryTimer = setTimeout(() => {
        this.discoveryTimer = null;
        // Timers may fire a moment before the clock reads the deadline.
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
      // Always on since the Labs switch and its flag retired (CAN-5986);
      // kept for controllers that still read it.
      available: true,
      signedIn: this.deps.signedInAccount() !== null,
      relayStatus: this.relayStatus,
      relayDetail: this.relayDetail,
      // Null until remote control is first used and the key exists.
      thisDevice: identity
        ? {
            deviceId: identity.deviceId,
            name: this.deps.deviceName(),
            platform: this.deps.platform,
          }
        : null,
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

  /** Delegated sessions attributed to a hosted root. */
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
    } catch {
      // Diagnostics never affect Remote Control.
    }
  }

  private telemetry(event: RemoteControlTelemetryEvent): void {
    try {
      this.deps.recordTelemetry?.(event);
    } catch {
      // Telemetry never affects Remote Control.
    }
  }

  /** Ends a session on purpose, remembering why for its `session_end`. */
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

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  /**
   * Whether paired computers may install this computer's updates. Off by
   * default on Linux, where an install needs administrator approval.
   */
  private remoteUpdatesSetting(settings: {
    allowRemoteUpdates?: boolean | undefined;
  }): boolean {
    return settings.allowRemoteUpdates ?? this.deps.platform !== 'linux';
  }

  /** Paired computers controlling this one may install its updates now. */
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

  /**
   * Paired desktop controllers may open this computer's local web servers
   * now: Allow incoming, this computer's consent and the flag are all on.
   */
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

  /**
   * Revokes web preview when it stops being allowed. Every stream resets at
   * once and no new one is dialed, and a session that carried preview ends
   * without resume (`RemoteHostSession.endWithoutResume`), so nothing it
   * held for a resume is replayed; its controller reconnects to a hello that
   * offers no preview. Frames already handed to the relay still drain. When
   * Allow incoming turned off, `endAllControl` ends every session instead,
   * so each controller still hears it was revoked, and none of those
   * sessions resumes either (`RemoteHostSession.end`).
   */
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
      // The session's own record, not the dialer's: a narrowing may have
      // given it a fresh dialer after it carried preview.
      if (hostSession.carriedPreviewData) {
        this.webPreviewDialers.delete(hostSession);
        hostSession.endWithoutResume();
      } else {
        entry.dialer = entry.create();
      }
    }
  }

  /**
   * Serves one HTML file, with its folder, to `controllerDeviceId`'s preview
   * tabs (CAN-8743). The host session already checked that this controller
   * negotiated preview and that preview is allowed; the file must name its
   * project and be inside that project's roots.
   */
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
    // Preview may have been revoked while the file was checked.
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

  /**
   * Resets every preview stream of one paired computer's sessions now and
   * refuses its opens until the returned resume is called. A session that
   * carried preview ends without resume; any other gets a fresh dialer, which still checks authorization and that preview is
   * allowed on every open once resumed.
   */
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
        // It may hold preview bytes for a resume: it ends now, without
        // resume, whether or not the narrowing saves.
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

  /**
   * This computer's web preview consent (CAN-7712). Turning it off applies
   * at once, before the save, and holds even if the save fails, until an
   * opt-in saves; turning it on counts only once saved.
   */
  async setAllowWebPreview(allow: boolean): Promise<RemoteControlState> {
    const webPreview = this.deps.webPreview;
    if (!webPreview) throw new Error('Web preview is not available.');
    const saving = webPreview.store.set(allow);
    // An opt-out already reads as off; revoke before the save settles.
    this.noteWebPreviewAllowed();
    try {
      await saving;
    } finally {
      this.noteWebPreviewAllowed();
      // The Settings switch hears that a failed opt-out holds, though the
      // call fails.
      this.scheduleBroadcast();
    }
    return this.snapshot();
  }

  /** A paired controller's name, or null for a device this one doesn't know. */
  controllerName(deviceId: string): string | null {
    return this.controllerNames.get(deviceId) ?? null;
  }

  async setAllowRemoteUpdates(allow: boolean): Promise<RemoteControlState> {
    const saving = this.deps.store.update((current) => ({
      ...current,
      allowRemoteUpdates: allow,
    }));
    if (!allow) {
      // Refused at once, without waiting for the save, and a cache refresh
      // that reads the old value meanwhile cannot turn it back on.
      this.disallowingRemoteUpdates += 1;
      this.setSettingsCache({
        ...this.settingsCache,
        allowRemoteUpdates: false,
      });
    }
    try {
      await saving;
      // An opt-in counts only once saved; a failed one leaves it off.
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

  /**
   * This computer's inventory sync switch (CAN-5986). Turning it off
   * persists the switch and adds the account whose documents must be
   * deleted to the pending list, in one write; the inventory service then
   * deletes them while that account is signed in. Signed out, that is the
   * last account signed in on this install, so its delete runs at its next
   * sign-in; with none ever signed in, nothing is added or deleted. Turning
   * it on drops that same account's pending delete only: another account
   * confirmed its own, and this account's re-sync does not replace its
   * documents. Neither direction depends on Allow incoming. A data-sharing
   * choice, not a grant, so it never reconciles the relay.
   */
  async setInventorySyncEnabled(enabled: boolean): Promise<RemoteControlState> {
    const keys = this.signedInAccountKeys();
    // `undefined` drops the key when the file is written.
    const saved = await this.deps.store.update((current) => {
      // Every form of the account this switch speaks for: the signed-in
      // one (with any forms remembered for it), or signed out the last one
      // signed in here. Matching on all of them drops or keeps a marker
      // whichever form it was saved under.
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
      // Every form goes in, so the delete matches at a sign-in that knows
      // only one of them, even after another account was remembered here.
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

  /**
   * Records the signed-in account's key forms (`signedInKeys`, the same
   * source `setInventorySyncEnabled` uses) as the last account signed in on
   * this install, for an inventory opt-out made while signed out. Called
   * only when they changed, so a reconcile adds no write otherwise; a
   * failed write is retried by the next reconcile and never holds the relay
   * back. It also migrates the single `inventoryLastSignedInAccount` an
   * earlier build wrote: reconcile calls it while that field is present,
   * even signed out, and every write drops the field, so the migration is
   * idempotent and runs until the field is gone.
   */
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

  /**
   * One account's delete succeeded: drop `accountKeys`, every form that
   * account had when its delete started, from the pending list. Nothing is
   * read from the current sign-in, which may have changed meanwhile. Other
   * accounts' pending deletes stay.
   */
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

  /** The inventory service reports its delete progress for the settings row. */
  setInventoryDeleteStatus(status: RemoteControlInventoryDeleteStatus): void {
    if (this.inventoryDeleteStatus === status) return;
    this.inventoryDeleteStatus = status;
    this.scheduleBroadcast();
  }

  /**
   * The keys a pending inventory delete may be saved under for the
   * signed-in account: its current forms and, when they share a key with
   * the remembered account, every form remembered for it, so a marker saved
   * under the server ID still matches a sign-in that knows only the
   * digest. Empty when signed out: a delete runs only while signed in.
   */
  inventoryAccountKeys(): string[] {
    const keys = this.signedInAccountKeys();
    if (keys.length === 0) return [];
    return [...accountKeyForms(this.inventoryAccountKeyFormsCache, keys)];
  }

  /**
   * Every key the signed-in account is known by, the marker's form first,
   * so a key that changed form between a credential digest and a server ID
   * still matches its pending delete. Empty when signed out.
   */
  signedInAccountKeys(): string[] {
    const primary = this.deps.signedInAccount();
    if (primary === null) return [];
    const others = (this.deps.signedInAccountKeys?.() ?? []).filter(
      (key) => key !== primary,
    );
    return [primary, ...others];
  }

  /**
   * Whether a paired device controls this computer right now: one or more
   * host sessions are open. Chat waits count it as an attached client.
   */
  hasConnectedController(): boolean {
    return this.hostSessions.size > 0;
  }

  async setAllowIncoming(allow: boolean): Promise<RemoteControlState> {
    this.allowIncomingGeneration += 1;
    // An explicit choice also settles the one-time Portal migration.
    const saving = this.deps.store.update((current) => ({
      ...current,
      allowIncoming: allow,
      migratedOptIn: true,
    }));
    if (!allow) {
      // Revocation takes effect at once, without waiting for the save, and
      // holds even if saving fails; the error still reaches the caller.
      this.disallowingIncoming += 1;
      this.incomingEpoch += 1;
      this.setSettingsCache({ ...this.settingsCache, allowIncoming: false });
      // Announce from the cache just updated, before ending sessions, so
      // controllers see this computer stop accepting control and do not
      // reconnect into a refusal they would read as a removed pairing. The
      // relay can still deliver it late or drop it; web controllers also
      // forget such a refusal once this computer comes back.
      this.relay?.announce();
      this.endPairingWindow('disabled');
      this.clearExpectedPairing();
      this.endAllControl();
    }
    try {
      await saving;
    } finally {
      if (!allow) {
        // The cache now refuses on its own; drop anything that got through.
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
      // Cut the windowless session off before the save, and keep new holds,
      // calls and sends out while it is pending (CAN-7756).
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
        // The pairing is already gone from the cache; drop its connection
        // too, even if saving failed.
        this.connections.get(request.deviceId)?.release();
        this.connections.delete(request.deviceId);
        this.windowless.close(request.deviceId);
        this.unpairingHosts.delete(request.deviceId);
        this.deps.windows.close(request.deviceId);
      }
    } else {
      // Bound before the save, so an account change during it can't move
      // the revocation to another account.
      const revokeAtRelay = this.deps.prepareRelayRevocation?.() ?? null;
      try {
        await this.removeController(request.deviceId, { cutOffFirst: true });
      } finally {
        // Local authorization is already cut, even if the save failed.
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

  /**
   * Removes one controller's pairing and ends every session attributed to
   * it, delegated hosted sessions included. A pairing of that device still
   * in progress can no longer save. `cutOffFirst` ends sessions before the
   * save; otherwise they end once it settles, so a controller revoking its
   * own pairing hears the answer first.
   */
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
    // Refused at once, even before the save lands and if saving fails.
    this.revokingControllers.add(deviceId);
    // Attachment pictures stop now, not when the session ends: a controller
    // revoking its own pairing gets its reply first and its ending later.
    for (const session of Array.from(this.hostSessions)) {
      if (
        session.controllerDeviceId === deviceId ||
        session.attributedDeviceId === deviceId
      )
        session.stopAttachmentPreviews();
    }
    if (options.cutOffFirst) {
      this.closeControllerSessions(deviceId, 'revoked', 'removed');
    }
    try {
      await saving;
    } finally {
      if (options.cutOffFirst) {
        this.closeControllerSessions(deviceId, 'revoked', 'removed');
      } else {
        // After the reply to the revoking request has been sent.
        setImmediate(() =>
          this.closeControllerSessions(deviceId, 'revoked', 'removed'),
        );
      }
      this.revokingControllers.delete(deviceId);
      this.scheduleBroadcast();
    }
  }

  /**
   * Ends the controller's current session. It stays paired, but does not
   * reconnect on its own: it waits until its user opens this computer again.
   */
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

  /** Sessions of the device itself and those attributed to it. */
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

  // -------------------------------------------------------------------------
  // Pairing window
  // -------------------------------------------------------------------------

  /**
   * Arms a ten-minute, single-use pairing secret, replacing any earlier one,
   * and returns the link that carries it. The secret lives only in this
   * process: disabling Remote Control or restarting the app invalidates it.
   */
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

  // -------------------------------------------------------------------------
  // Host side: this computer being controlled
  // -------------------------------------------------------------------------

  /** Synchronous: uses the settings snapshot refreshed on every change. */
  private incomingAllowed(): boolean {
    return (
      this.disallowingIncoming === 0 &&
      this.deps.store.peek()?.allowIncoming === true
    );
  }

  /** What the relay authenticated this peer as, or null when unknown. */
  private presenceKind(peerDeviceId: string): DeviceKind | null {
    const relay = this.relay;
    if (!relay) return null;
    return authenticatedPresenceKind(
      relay.peers.find((peer) => peer.deviceId === peerDeviceId),
      relay.features,
    );
  }

  /**
   * Authorizes an incoming handshake, before hello2 and again after hello3.
   * The grant names the controller profile the session is held to.
   */
  private async authorizeHandshake(
    request: HandshakeAdmission,
  ): Promise<SessionGrant | null> {
    if (!this.incomingAllowed()) return null;
    const presence = this.presenceKind(request.peerDeviceId);
    // A relay that authenticates kinds lists every connected peer, so a peer
    // missing from its presence is refused, never read as a legacy desktop.
    if (
      presence === null &&
      this.relay?.features.includes(DEVICE_RELAY_FEATURE_DEVICE_KIND) === true
    )
      return null;
    if (request.purpose === 'pair') {
      if (request.delegation !== null) return null;
      // Pairing ignores versions and pins; the kind is what the relay says,
      // or the legacy desktop profile when it cannot say.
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
    // Narrow desktop to the authenticated restricted kind, durably, before
    // granting anything.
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

  /** Persists a desktop pairing's narrowing; false when it did not save. */
  private async narrowController(
    record: PairedDevice,
    kind: Exclude<DeviceKind, 'desktop'>,
  ): Promise<boolean> {
    // Preview streams of the wider profile stop now, and no new one opens
    // until the save settles: until then the cached pairing may still say
    // desktop.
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
      // Sessions opened under the wider profile lose their authority now.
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

  /**
   * The Orchestrator reads a first-party session's channel gets: Slack's own
   * (CAN-7604), or a later channel's held to that channel's entries
   * (CAN-9004). Nothing for any other session.
   */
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
    // Only a relay-authenticated hosted device may present a delegation.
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

  /**
   * Whether a live session keeps its authority. Checked on every request and
   * event, so a revocation, a narrowing or a lapsed delegation holds even if
   * the session outlived it. Nothing is cached past the current settings.
   */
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

  /**
   * Whether a hosted root is still paired here as hosted, is not being
   * revoked, and Allow incoming is on. Its delegated sessions come and go;
   * this is the pairing they all act for.
   */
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

  /**
   * Whether a live session may still commit a send or new chat its
   * controller started (CAN-7872): it has not ended and keeps its authority.
   */

  private sessionStillServes(
    hostSession: RemoteHostSession,
    session: SecureSession,
  ): boolean {
    return (
      this.hostSessions.has(hostSession) &&
      // Ending (a disconnect draining its last replies): it no longer serves.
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
    // Authorized at the handshake, but revoked while it finished.
    if (grant === null || !this.sessionStillAuthorized(session)) {
      session.close('closed');
      return;
    }
    const attributedDeviceId = grant.rootDeviceId ?? session.peerDeviceId;
    let appAdvisor: RemoteAppAdvisorSurface | null = null;
    // Web preview serves desktop controllers only; the host session refuses
    // the method to every other kind before it reaches the dialer. It adds
    // no IPC channel or agent tool, so it has no agent action surface; the
    // CAN-7705 security review and inventory record that disposition.
    const webPreview =
      grant.kind === 'desktop' && this.deps.webPreview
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
            ...(this.deps.webPreview.htmlFiles
              ? {
                  serveHtmlFile: (
                    controllerDeviceId: string,
                    params: PreviewHtmlFileParams,
                  ): Promise<PreviewHtmlFileResult> =>
                    this.serveHtmlFile(controllerDeviceId, params),
                }
              : {}),
            // One stream ceiling for the session, its hello and its dialer:
            // the paired computer's budget.
            tunnelMaxStreams:
              this.webPreviewBudget(attributedDeviceId).limits.maxStreams,
          }
        : {};
    // Before the phone's hello, which names its Orchestrator and carries its
    // avatar (CAN-10102, CAN-10020).
    const registryRead =
      grant.kind === 'mobile'
        ? this.deps.orchestratorName?.refresh()
        : undefined;
    // Every window of the session takes and releases edit holds as one owner.
    const holdOwner = `remote-session:${randomUUID()}`;
    const hostSession = new RemoteHostSession({
      ...webPreview,
      session,
      createBridge: (surface, exactWorktreeBaseBranch): Promise<HostBridge> =>
        this.deps.createBridge(
          session.peerDeviceId,
          surface,
          exactWorktreeBaseBranch,
          (): boolean => this.sessionStillServes(hostSession, session),
          // Bridges start after the hello, which fixes the session's mode.
          hostSession.isOneWindow,
          hostSession.readsSendRefusal,
          holdOwner,
          // Only an authenticated, directly paired desktop: a legacy grant
          // defaults to desktop without proof (CAN-9188).
          grant.kind === 'desktop' &&
            grant.kindAuthenticated &&
            grant.rootDeviceId === null &&
            !hostSession.isOneWindow,
          grant.kind,
          hostSession.supportsCodexPersistentEffort,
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
        // Its holds go with it, however it ends: a disconnect, a crashed
        // window, or a revoked pairing (CAN-8548).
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
        // Its HTML file servers close with the controller's last session.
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
      // The session serves it to browser and mobile people only.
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
    // A registry first loaded after the phone's hello and its own read of
    // the Orchestrator's identity: the phone reads it again (CAN-10020).
    void registryRead?.then(
      () => hostSession.cueBotIdentities(),
      () => undefined,
    );
    if (grant.kind === 'desktop' && this.deps.webPreview) {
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
      // A delegated session closes when its delegation does.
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

  /**
   * A hosted session's chat command, attributed to the pinned hosted root it
   * acts for and this computer's signed-in account, both read now. Refused
   * when either is unknown: an agent's message is never sent unattributed.
   */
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
    if (
      firstPartyClient === undefined ||
      !isHostedMessagingFirstPartyClient(firstPartyClient)
    )
      return dispatch(request, { ...attribution, canCommit });
    // A messaging channel sends over pooled sessions the web closes about a
    // minute after each send, while its message may wait in the chat's queue
    // behind a running turn far longer. Until the command is accepted, the
    // session's own check decides (CAN-7872); a command that fails keeps it.
    // After acceptance, a row it left queued or held is the hosted root's, so
    // it is held to the root's pairing (CAN-7877): unpairing or Allow incoming
    // off still refuses it, and the session closing no longer cancels it
    // unsent. The session's delegation expiry deliberately doesn't apply
    // then: a hosted delegation lives at most HOSTED_DELEGATION_MAX_MS (10
    // minutes), so bounding the row by it would drop any message queued
    // longer. The web's reply worker re-resolves the sender's link before it
    // posts anything, so a revoked link still gets no reply.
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

  /** A connected controller's App Advisor window, for its calls and tools. */
  appAdvisorSurfaceForController(
    deviceId: string,
  ): RemoteAppAdvisorSurface | null {
    const session = this.hostSessionForController(deviceId);
    return session ? (this.appAdvisorSurfaces.get(session) ?? null) : null;
  }

  /**
   * The live session that owns a bridge, for the bridge's dialog, App
   * Advisor and sign-in requests. A controller can hold several sessions,
   * such as its window's and a windowless one (CAN-7756), each with its own
   * bridges, so the controller alone does not say which one asked.
   * One-window sessions (CAN-7758) have no window for these requests, so a
   * bridge of one gets none: the request is answered here as cancelled.
   */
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

  /** The App Advisor window of the session that owns a bridge. */
  appAdvisorSurfaceForBridge(sender: {
    id: number;
  }): RemoteAppAdvisorSurface | null {
    const session = this.hostSessionForBridge(sender);
    return session ? (this.appAdvisorSurfaces.get(session) ?? null) : null;
  }

  /**
   * A live session of the controller that serves its windows, for requests
   * not tied to a bridge. One-window sessions (CAN-7758) have no window for
   * them, so only a session whose hello confirmed the separate window per
   * computer is returned.
   */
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

  /** Whether a pairing admitted under `admission` may still be saved. */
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

  /**
   * Pins the controller, atomically refusing when the connection closed,
   * Remote Control was turned off or the device was removed meanwhile.
   * True only once the pairing is durable.
   */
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

  /**
   * Link pairing: verifies `HMAC-SHA256(secret, label || transcriptHash)` in
   * constant time, consumes the secret, and pins the device, one request at
   * a time so a proof is never used twice. Any failure refuses outright; it
   * never falls back to asking on this computer.
   */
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
    // Only a relay-authenticated interactive kind may pair by link.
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
    // Single use: spent before pinning, so a failed save needs a new link.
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
        // Portable controllers check this computer's features before they
        // pair. Identity only: a pairing session serves nothing else.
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

  /** A pairing without a link: the person here compares codes and decides. */
  private async askToPair(
    session: SecureSession,
    rpc: RpcPeer,
    request: PairRequestParams,
    grant: SessionGrant,
    admission: PairingAdmission,
    pairingId: string,
  ): Promise<boolean> {
    // Checked before the request is listed in `incoming` or any pairing event
    // is emitted, so an expected pairing never shows a prompt or a code.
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
    // The other device saves the pairing only once it hears the answer;
    // after the connection closes it never will, so neither does this one.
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

  // -------------------------------------------------------------------------
  // Connect Slack: the one expected hosted pairing (CAN-7606)
  // -------------------------------------------------------------------------

  /**
   * Arms the expectation that the account's hosted root `controllerDeviceId`
   * is about to pair this computer, replacing any earlier one. The next
   * hosted pairing from exactly that device, under the account signed in
   * now, while Allow incoming is on and within two minutes, is approved with
   * no prompt. Null when no account is signed in. `clear` disarms it unless
   * a later arm replaced it.
   */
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

  /**
   * Consumes the expectation for a pairing request from its bound device and
   * says whether that request is the expected one. A request from any other
   * device leaves it armed. Consumed before deciding, so a second request
   * from the same device, or one after a refusal, gets the normal prompt.
   */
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

  /** Pins an expected hosted pairing: no prompt, no code shown. */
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

  /** This computer's relay device ID, creating its key on first use. */
  async thisRelayDeviceId(): Promise<string> {
    return (await this.ensureIdentity()).deviceId;
  }

  /**
   * This computer's relay identity and device info, for a live-share viewer
   * connection of its own (CAN-10120): the same key, so the relay attests
   * the same device the token names.
   */
  async liveShareViewerIdentity(): Promise<{
    identity: DeviceKeyPair;
    deviceInfo: () => DeviceRelayDeviceInfo;
  }> {
    const identity = await this.ensureIdentity();
    return { identity, deviceInfo: () => this.deviceInfo() };
  }

  /** Whether this computer holds a pairing with a hosted controller. */
  hasHostedController(): boolean {
    return (
      this.deps.store
        .peek()
        ?.pairedControllers.some(
          (controller) => deviceKindOrDefault(controller) === 'hosted',
        ) ?? false
    );
  }

  /**
   * Resolves true once the relay is connected with Allow incoming on, which
   * is when the relay lists this computer as accepting Remote Control; false
   * after `timeoutMs` or when `signal` aborts.
   */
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

  // -------------------------------------------------------------------------
  // Controller side: this computer controlling paired ones
  // -------------------------------------------------------------------------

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
      // An approved pairing is already decided: while it saves, it finishes
      // and stays shown; once it has an outcome, this only dismisses it.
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

  /**
   * Runs an update step on a paired computer this one can't control because
   * it runs an older protocol (CAN-5899).
   */
  async updateHost(request: RemoteControlUpdateHostRequest): Promise<void> {
    await this.connectionForDevice(request.deviceId).updateHost(request.action);
    this.scheduleBroadcast();
  }

  /**
   * The partition a paired computer's preview tabs load in (CAN-8762);
   * fails unless that computer offers web preview now.
   */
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

  /**
   * A person's grant of one certificate in `deviceId`'s preview (CAN-8745):
   * its preview moves to a partition that also trusts `key`.
   */
  trustWebPreviewCertificate(
    deviceId: string,
    key: string,
    session: object,
  ): Promise<WebPreviewTrustOutcome> {
    if (!this.webPreviews) return Promise.resolve('unavailable');
    return this.webPreviews.trust(deviceId, key, session);
  }

  /** `deviceId`'s open preview session, which a grant is bound to (CAN-8745). */
  webPreviewSession(deviceId: string): object | null {
    return this.webPreviews?.session(deviceId) ?? null;
  }

  /** Whether `deviceId` offers web preview to this computer now. */
  webPreviewAvailable(deviceId: string): boolean {
    return this.webPreviews?.available(deviceId) ?? false;
  }

  /** Told when a paired computer's preview closes, so its tabs close too. */
  onWebPreviewClosed(listener: (deviceId: string) => void): () => void {
    return this.webPreviews?.onClosed(listener) ?? ((): void => undefined);
  }

  /** Told when a computer's open preview loses its session (CAN-8745). */
  onWebPreviewSessionLost(listener: (deviceId: string) => void): () => void {
    return this.webPreviews?.onSessionLost(listener) ?? ((): void => undefined);
  }

  /** Called when a remote window closes. */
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
        // The ended session's pickers and waiting reveals no longer apply.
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

  /**
   * Opens this computer's own session with a paired computer, without a
   * window, or joins the one already open. It is separate from the
   * computer's window, which keeps its own session. It reconnects and
   * resumes as the window's does, and stays until every hold is released,
   * the computer is unpaired, remote control stops or the app quits. Calls
   * and sends go through `invokeComputer` and `sendToComputer`; what the
   * computer reports reaches `onComputerEvent`. Refused unless
   * `windowlessSession` was given. `joinOnly` never opens a session.
   */
  async holdComputer(
    deviceId: string,
    options?: { joinOnly?: boolean },
  ): Promise<PairedComputerHold> {
    this.assertCanHold();
    await this.deps.store.read();
    // The cache, not the read: an unpairing that started during the read
    // has already left it.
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
    // Remote control may have stopped during the read.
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

  /**
   * Calls a channel the windowless policy allows on a held computer.
   * `stillWanted` is asked again right before dispatch; false sends nothing.
   */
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

  /**
   * Whether the relay still runs under the signed-in account, in any of its
   * key forms. Another account's sign-in stops the relay only once
   * `reconcile` has read the settings, so a call that waited for a
   * connection meanwhile is refused here, as it goes (CAN-9439).
   */
  private relayAccountHolds(): boolean {
    if (this.relay === null || this.relayAccount === null) return false;
    return this.signedInAccountKeys().some(
      (key) => key === this.relayAccount || this.relayAccountKeys.has(key),
    );
  }

  /**
   * Runs an update step on a held computer that needs an update before the
   * two can connect (CAN-7770); see `updateHost` for a computer's window.
   */
  updateComputer(
    deviceId: string,
    action: PairedComputerUpdateAction,
    allowed?: HostUpdateAllowed,
  ): Promise<void> {
    return this.windowless.updateComputer(deviceId, action, allowed);
  }

  /** Sends to a held computer; see `invokeComputer`. */
  sendToComputer(
    deviceId: string,
    channel: string,
    args: unknown[],
    stillWanted?: () => boolean,
  ): void {
    this.windowless.send(
      deviceId,
      channel,
      args,
      () => this.relayAccountHolds() && (stillWanted?.() ?? true),
    );
  }

  /**
   * Pushes, reconnects and closes of every windowless session, each tagged
   * with its computer. Returns the removal.
   */
  onComputerEvent(listener: PairedComputerListener): () => void {
    return this.windowless.addListener(listener);
  }

  /** Closes every windowless session, as the app quits. */
  closeWindowlessConnections(): void {
    this.windowless.closeAll();
  }

  /**
   * Turns windowless sessions on with `policy`, or off with null (the
   * one-window switch, CAN-7761). Either way every open one closes and its
   * holds are dropped, reported to `onComputerEvent` as `closed`.
   */
  setWindowlessSession(policy: WindowlessSessionPolicy | null): void {
    this.windowless.setPolicy(policy);
  }

  /**
   * A paired computer's state for the main window: why it can't be used
   * (with both versions when one needs an update), or what it serves. From
   * memory only: the pairing cache, presence and the held connection.
   */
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

  /** A computer's App Advisor window here opened, closed, or changed focus. */
  reportAppAdvisorWindowState(
    deviceId: string,
    state: AppAdvisorWindowStateParams,
  ): void {
    this.connections.get(deviceId)?.reportAppAdvisorWindowState(state);
  }

  /** A remote window's tunneled call. */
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

  /**
   * Opening a file in its default app would happen on the controlled
   * computer's screen, so the file opens in this computer's default app
   * instead, from a copy read through the session and stored here.
   */
  private async openFileLocally(
    deviceId: string,
    args: unknown[],
    surface: RemoteSurface,
  ): Promise<void> {
    const target = parseFileOpenTarget(args);
    // One session carries the whole copy: if the window closes or the session
    // drops, the copy fails instead of reconnecting, and nothing opens.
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

  /**
   * A person's click on a paired computer's HTML file, in that computer's
   * main window, opens in its preview dock with the file's folder served by
   * that computer (CAN-8743). Returns false to copy the file as before: the
   * window isn't the main one, the click names no project, the computer
   * offers no preview, it refused, or it predates `preview.html-file`.
   */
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

  /**
   * A host released before `file.read` can still send a picture of up to
   * 5 MB through its preview; anything else stays unavailable there.
   */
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

  /** Sends a file from this computer; returns its path on the other one. */
  upload(
    deviceId: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<string> {
    return this.connectionForDevice(deviceId).upload(fileName, bytes);
  }
}
