import {
  requestsCodexPersistentEffort,
  type PhoneCustomBot,
  type PhoneOrchestratorIdentity,
} from '@canopy/protocol/remote-control';
import {
  LEGACY_PERSISTENT_EFFORT_REFUSAL,
  legacyPersistentEffortProjection,
} from './persistent-effort-compatibility';
import { WORKFLOW_WEBHOOK_COMPUTER_CHANNELS } from '@canopy/protocol/workflow-webhooks';
import { BOT_TRIGGERS_DELIVER_CHANNEL } from '@canopy/protocol/bots/bot-trigger-delivery';
import { assertLegacyWorktreeBaseRequest } from '../worktree-base-capability';
import {
  pairedPullRequestRefreshThrottled,
  pairedPullRequestRefreshTask,
  rememberPairedRefresh,
} from './paired-pull-request-refresh';
import { voiceCallServed } from '../../voice-call/gate';
import {
  IPC_CHANNELS,
  type ChatInterestDeclaration,
} from '@canopy/desktop-shared/types';
import {
  ONE_WINDOW_CAPABILITIES,
  oneWindowPushAllowed,
  oneWindowPushArgs,
  REMOTE_IPC_CHANNELS,
} from '@canopy/protocol/remote-control/channels';
import { readInstalledItemPushCorrelation } from '../../installed-items/installed-item-push';
import type { RemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import type { BrowserWindow } from 'electron';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import type { HostedInvocationProfile } from '@canopy/protocol/remote-control/channels';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { ChatEventInterestFilter } from '../../ipc/chat-event-interest';
import { shouldDropObservabilityEvent } from '../../ipc/observability-event-interest';
import { getObservabilityService } from '../../observability';
import type {
  RemotePushSummary,
  RemoteRequestSummary,
} from '@canopy/execution-engine/types/observability';
import {
  learnControllerBotMemoryPush,
  projectControllerBotMemoryPush,
  projectControllerBotMemoryResult,
  type ControllerBotMemoryReads,
} from './controller-bot-memory';
import {
  orchestratorHelloGlyph,
  phoneCustomBots,
  phoneOrchestratorIdentity,
  projectControllerBotIdentity,
  type ControllerBotIdentityRead,
  type ControllerCustomBotsRead,
  type ControllerBotImageUrlRead,
  type ControllerBotIdentityExtras,
  type ControllerBotRegistryRefresh,
} from './controller-bot-identity';
import {
  projectPhoneChatPush,
  projectPhoneChatReply,
} from './phone-chat-reply-budget';
import {
  remoteLiveTaskPush,
  remoteLiveTaskResult,
} from './live-task-remote-text';
import {
  secretSafeAgentTranscript,
  secretSafeTaskOutput,
} from './agent-transcript-secrets';
import { requestNamesLiveChat } from './paired-window-chat';
import { projectControllerHostOnly } from './controller-host-only';
import type { RemoteSurface } from '@canopy/desktop-shared/remote-control/surfaces';
import { describeLegacyControllerRefusal } from '../protocol-version';
import { SessionClock, type HostClocks } from './session-clock';
import {
  AppAdvisorWindowStateParamsSchema,
  AccountProxySignInCallbackParamsSchema,
  McpSignInCallbackParamsSchema,
  CoreCallParamsSchema,
  CoreSubscribeParamsSchema,
  CoreUnsubscribeParamsSchema,
  DialogOpenResultSchema,
  DESKTOP_SEND_REFUSAL_MIN_PROTOCOL_VERSION,
  HelloParamsSchema,
  FileReadParamsSchema,
  PreviewHtmlFileParamsSchema,
  type PreviewHtmlFileParams,
  type PreviewHtmlFileResult,
  InvokeParamsSchema,
  InvokeRequestParamsSchema,
  type PluginInstallRefreshNotice,
  PairRevokeParamsSchema,
  REMOTE_BROWSER_CORE_OPERATIONS,
  REMOTE_CORE_DEFAULT_DEADLINE_MS,
  REMOTE_CORE_GATE_CODES,
  REMOTE_CORE_OPERATIONS,
  REMOTE_EVENTS,
  REMOTE_TRANSPORT_RESUME_VERSION,
  REMOTE_TUNNEL_VERSION,
  REMOTE_METHODS,
  TUNNEL_INITIAL_WINDOW_BYTES,
  TUNNEL_MAX_STREAMS,
  RemoteProtocolMismatchError,
  RemoteArgumentsRefusedError,
  RemoteChannelUnavailableError,
  RemoteControllerRefusedError,
  SecretRequestSettleParamsSchema,
  UnknownRemoteMethodError,
  UploadPutParamsSchema,
  type AppAdvisorWindowParams,
  type AppAdvisorWindowStateParams,
  type AccountProxySignInCallbackParams,
  type AccountProxySignInOpenParams,
  type McpSignInCallbackParams,
  type McpSignInCallbackResult,
  type McpSignInOpenParams,
  type CoreCallParams,
  type CoreCallResult,
  type DialogOpenParams,
  type DialogOpenResult,
  type HelloParams,
  type HelloResult,
  type PairRevokeResult,
  type RemoteVersion,
  type RemoteSessionEndReason,
  type SecretRequestSettleResult,
} from '../remote-protocol';
import {
  RpcDiscardableReply,
  RpcPeer,
  RpcPublicError,
} from '../transport/rpc-peer';
import type {
  SecureSession,
  SessionCloseReason,
} from '../transport/session-manager';
import type { HostBridge } from './bridge-window';
import {
  endRemoteInterfaceLease,
  openRemoteInterfaceLease,
} from '../../canopy-runtime/interface-tools/remote-interface-leases';
import {
  HOST_FEATURES,
  channelRoutedToCore,
  controllerInvokeDecision,
  controllerMayInvoke,
  controllerMayUseChannel,
  controllerPushWithheld,
  controllerKindPushWithheld,
  controllerKindPushArgs,
  negotiateHello,
  oneWindowMayInvoke,
  oneWindowMaySend,
  oneWindowMayUseChannel,
} from './controller-profile';
import type { HostFileReader } from './file-reads';
import {
  BrowserSignInTextScrubber,
  browserHarnessErrorMessage,
  projectBrowserPush,
  projectBrowserResult,
} from './browser-host-paths';
import { controllerInvokeRefusal } from './controller-invoke-refusals';
import {
  projectControllerPush,
  projectControllerResult,
} from './controller-remote-urls';
import {
  ControllerUrlWritebacks,
  type StoredStartPages,
} from './controller-url-writebacks';
import type { MainWindowPushSource } from './main-window-pushes';
import { createPushForwarder, type PushForwarder } from './push-forwarder';
import { RemotePushSummaryAccumulator } from './push-summary';
import { RemoteRequestSummaryAccumulator } from './request-summary';
import type { RemoteCoreAccess } from './remote-core-access';
import type { RemoteUploadStore } from './uploads';
import {
  TunnelStreamMux,
  type TunnelOpenDecision,
  type TunnelOpenHandler,
  type TunnelOpenRequest,
} from '../tunnel/stream-mux';

export interface HostSessionOptions {
  session: SecureSession;
  /** One bridge per controller window, made on that window's first call. */
  createBridge: (
    surface: RemoteSurface,
    exactWorktreeBaseBranch: boolean,
  ) => Promise<HostBridge>;
  mainWindowPushes: MainWindowPushSource;
  uploads: RemoteUploadStore;
  /** Reads files the controller opens in its own default app. */
  readFile: HostFileReader;
  /**
   * Serves one HTML file, with its folder, to this controller's preview
   * tabs (CAN-8743). Without it `preview.html-file` is unknown.
   */
  serveHtmlFile?: (
    controllerDeviceId: string,
    params: PreviewHtmlFileParams,
  ) => Promise<PreviewHtmlFileResult>;
  disposition: (channel: string) => RemoteChannelDisposition;
  /**
   * The controller profile the handshake authorized. Every invoke, send and
   * push is checked against it; it never changes during a session.
   */
  kind: DeviceKind;
  /**
   * The pinned device the session acts for: the controller itself, or the
   * hosted root a delegated session is attributed to.
   */
  attributedDeviceId: string;
  /**
   * Removes the attributed device's pairing and ends its sessions, saved
   * before it resolves. Without it the host does not serve `pair.revoke`.
   */
  revokeOwnPairing?: () => Promise<void>;
  /**
   * Whether the controller may still control this computer. Checked on every
   * request, so a revocation holds even if a session outlived it.
   */
  isAuthorized: () => boolean;
  /**
   * Serves a hosted session's `chat:command` on this computer instead of the
   * bridge window, stamping the agent attribution it derives from the
   * session (CAN-5985). A hosted session without it is refused the channel.
   */
  hostedChat?: (request: unknown) => Promise<unknown>;
  /**
   * What a hosted session's verified delegation says it is (CAN-7604): a
   * Slack session may reach the Orchestrator's reviewed calls, which every
   * other hosted session is refused.
   */
  hostedProfile?: HostedInvocationProfile;
  /**
   * A messaging channel session's Orchestrator reads, served on this computer
   * for that session's channel (CAN-7604, CAN-9004). Without it a hosted
   * session's Orchestrator reads are refused.
   */
  hostedOrchestrator?: {
    /**
     * Whether a transcript read may name this chat in this Orchestrator Work
     * Entry: the channel's conversations entry, and a chat it sent to.
     */
    readsChat(entryId: string, chatId: string): Promise<boolean>;
    /**
     * The project a transcript read of this chat is served from, or null to
     * refuse it (CAN-9804): a Slack chat routed to a custom Bot lives in that
     * Bot's home, though the session names the Orchestrator's project. When
     * present it admits the read on its own, in one call; without it,
     * `readsChat` admits it and the read stays in the Orchestrator's project.
     */
    readProject?(entryId: string, chatId: string): Promise<string | null>;
    /** The turn status read, already admitted by the policy. */
    turnStatus(request: unknown): Promise<unknown>;
    /**
     * A Slack session's relevance check (CAN-9803), already admitted by the
     * policy. Absent for every other channel's session, which is refused it.
     */
    relevance?(request: unknown): Promise<unknown>;
  };
  /**
   * The computer's workflow webhook binding authority, served on this
   * computer to a session whose verified delegation names the
   * `webhook-workflow` client. Without it, or for any other session, its
   * six `workflow-webhooks:*` calls are refused.
   */
  hostedWorkflowWebhooks?: (
    channel: string,
    request: unknown,
  ) => Promise<unknown>;
  /**
   * Takes the cloud's Bot trigger events (CAN-10221), served on this
   * computer to a session whose verified delegation names the
   * `bot-triggers` client. Without it, or for any other session,
   * `bot-triggers:deliver` is refused.
   */
  hostedBotTriggers?: (request: unknown) => Promise<unknown>;
  /** This computer's version; a controller on another protocol is refused. */
  version: RemoteVersion;
  hello: () => Pick<HelloResult, 'name' | 'platform'>;
  /**
   * The Orchestrator's custom name as the Bots registry last read it
   * (CAN-10102), for a phone's hello; undefined without one. Absent in
   * tests.
   */
  orchestratorName?: () => string | undefined;
  /**
   * A chat's Bot as the Bots registry last read it, for a phone's
   * `chat:get-state` (display only) and the Orchestrator's avatar in its
   * hello; undefined with Bots off or for an unknown Bot. Absent in tests.
   */
  chatBotIdentity?: ControllerBotIdentityRead;
  /**
   * Where the cloud stores a Bot's image avatar, for the identity a phone
   * reads (CAN-10020); never waits on the upload. Absent, phones get no
   * picture and keep their own marks.
   */
  botImageUrl?: ControllerBotImageUrlRead;
  /**
   * Reloads the Bots registry when it changed on disk, before a phone's
   * identity read, so an edit the core daemon committed (a new avatar, a
   * Reset, a rename) reaches the phone without a reconnect. Absent in tests.
   */
  refreshBotRegistry?: ControllerBotRegistryRefresh;
  /**
   * Calls the listener when what `botImageUrl` answers may have changed (an
   * upload finished, the sign-in changed), so a phone's session cues it to
   * read again (`bots:changed`). Returns the unsubscribe.
   */
  botImageChanges?: (listener: () => void) => () => void;
  /**
   * The Orchestrator's Primary chat ID a person's send may address, null
   * while the Bots experiment is off, for a phone's `bots:list` reply.
   * Absent in tests, where it reads null.
   */
  orchestratorPrimaryChatId?: () => Promise<string | null>;
  /**
   * The custom Bots a phone lists (the Bots section's rule and order) and
   * their Primary chat IDs, for a phone's `bots:list` reply. Absent, a phone
   * lists the Orchestrator alone.
   */
  customBots?: ControllerCustomBotsRead;
  onClose: (reason: SessionCloseReason) => void;
  /**
   * Bytes the relay connection still holds for its peers, recorded with each
   * push summary (CAN-8954). Absent in tests.
   */
  relayQueuedBytes?: () => number | undefined;
  /** The bridge warmed after hello could not start. */
  onBridgeError?: (error: unknown) => void;
  /** The controller's App Advisor window for this computer changed. */
  onAppAdvisorWindowState?: (state: AppAdvisorWindowStateParams) => void;
  /**
   * Hands this controller's account proxy sign-in redirect to the proxy.
   * Without it the host answers that it does not serve the method.
   */
  completeAccountProxySignIn?: (
    controllerDeviceId: string,
    callback: AccountProxySignInCallbackParams,
  ) => Promise<void>;
  /**
   * Hands an MCP sign-in redirect this controller caught to the sign-in it
   * started from this session (CAN-7788). Without it hello does not offer
   * `features.mcpSignIn` and the method is unknown.
   */
  completeMcpSignIn?: (
    from: { controllerDeviceId: string; session: object },
    callback: McpSignInCallbackParams,
  ) => Promise<McpSignInCallbackResult>;
  /**
   * Core operations served to this controller whatever its protocol, listed
   * in hello. Without it the host answers that it does not serve them.
   */
  core?: RemoteCoreAccess;
  /** The clocks behind the session clock (CAN-4182); tests move them. */
  clock?: HostClocks;
  /**
   * Answers a waiting RequestSecrets form for a browser or mobile controller
   * (`secret-request.settle`, U7): the local form's own submit and decline.
   * Without it the host answers that it does not serve the method.
   */
  secretRequests?: RemoteSecretRequestPort;
  /**
   * Reads the start pages a project stores, so a start page URL a controller
   * sends back unchanged keeps its stored credential (CAN-7082). Without it a
   * controller's start page URL is refused.
   */
  storedStartPages?: StoredStartPages;
  /**
   * Dials each tunnel stream a desktop controller opens. Without it every
   * `tunnel.open` is refused as unavailable.
   */
  tunnelOpen?: TunnelOpenHandler;
  /**
   * Streams this session keeps open at once; defaults to
   * `TUNNEL_MAX_STREAMS`. A host that advertises `features.webPreview`
   * advertises the same number.
   */
  tunnelMaxStreams?: number;
  /**
   * Web preview (CAN-7705). When given, hello advertises
   * `features.webPreview` only to a desktop controller that asked for it
   * while it was allowed, and `tunnelOpen` serves only such a session.
   * Without it `tunnelOpen` alone decides, and nothing is advertised.
   */
  webPreview?: {
    /** Whether preview is allowed now (Allow incoming and the flag), read live. */
    allowed(): boolean;
  };
}

/** The six workflow webhook binding calls, served only on this computer. */
const WORKFLOW_WEBHOOK_CHANNEL_SET: ReadonlySet<string> = new Set(
  Object.values(WORKFLOW_WEBHOOK_COMPUTER_CHANNELS),
);

/** The local form's settlement, which this session reaches for a person. */
export interface RemoteSecretRequestPort {
  submit(
    request: {
      requestId: string;
      values: Record<string, string>;
      useHeld: string[];
    },
    answeredFrom: SecretRequestController,
  ): Promise<SecretRequestSettleResult>;
  decline(
    requestId: string,
    answeredFrom: SecretRequestController,
  ): Promise<SecretRequestSettleResult>;
}

/** The controller kinds a person answers secret requests from. */
type SecretRequestController = 'browser' | 'mobile';

/** Controllers that are a person on a paired browser or phone. */
function servesSecretRequests(
  kind: DeviceKind,
): kind is SecretRequestController {
  return kind === 'browser' || kind === 'mobile';
}

/** Streams one controller may hold open at once. */
const MAX_CORE_SUBSCRIPTIONS = 8;

function isEndFrame(frame: unknown): boolean {
  return (
    typeof frame === 'object' &&
    frame !== null &&
    'kind' in frame &&
    frame.kind === 'end'
  );
}

const APP_ADVISOR_WINDOW_TIMEOUT_MS = 15_000;
/** How long the controller may take to start catching an MCP sign-in. */
const MCP_SIGN_IN_OPEN_TIMEOUT_MS = 30_000;

/** Deployed mobile usage readers accept only the original account states. */
function projectControllerAccountProxyStatus(value: unknown): unknown {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('accounts' in value) ||
    !Array.isArray(value.accounts)
  )
    return value;
  return {
    ...value,
    accounts: value.accounts.map((account: unknown) =>
      typeof account === 'object' &&
      account !== null &&
      'status' in account &&
      account.status === 'sign-in-required'
        ? { ...account, status: 'error', signInRequired: true }
        : account,
    ),
  };
}

/** Whether an attachment preview reply carries the picture's bytes. */
function carriesPictureBytes(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    'ok' in result &&
    result.ok === true
  );
}

function gateRefusal(
  kind: string,
  code: string,
  message: string,
  retry: NonNullable<
    Extract<CoreCallResult, { ok: false }>['error']['retry']
  > = { kind: 'never' },
): Extract<CoreCallResult, { ok: false }> {
  return { ok: false, error: { kind, code, message, retry } };
}

/**
 * One controller's live session on this computer: replays each controller
 * window's calls through its own bridge window and forwards this computer's
 * pushes back. Nothing is replayed or forwarded until the controller's hello
 * shows it speaks a compatible protocol: the same version as this computer,
 * or a version its profile admits from a floor (restricted kinds, and desktop
 * controllers in one-window mode).
 */

export class RemoteHostSession {
  readonly rpc: RpcPeer;
  private readonly bridges = new Map<RemoteSurface, Promise<HostBridge>>();
  private readonly startedBridges = new Map<RemoteSurface, HostBridge>();
  /** Each bridge's WebContents id, kept for its lease: a closed window has none. */
  private readonly leasedWebContents = new Map<RemoteSurface, number>();
  private forwarder: PushForwarder | null = null;
  private readonly unsubscribers: Array<() => void> = [];
  private readonly chatEventInterestFilter = new ChatEventInterestFilter();
  private readonly signInText = new BrowserSignInTextScrubber();
  private closed = false;
  /** What this controller's requests cost this computer (2026-12-07). */
  private readonly requestSummary = new RemoteRequestSummaryAccumulator(
    (summary: RemoteRequestSummary) => {
      try {
        const memory = process.memoryUsage();
        getObservabilityService().recordAppDiagnostic({
          version: 1,
          timestamp: new Date().toISOString(),
          kind: 'remote_request_summary',
          remoteRequestSummary: summary,
          mainHeapUsedBytes: memory.heapUsed,
          mainRssBytes: memory.rss,
        });
      } catch {
        // A best-effort local diagnostic cannot hold a remote session open.
      }
    },
  );
  private readonly pushSummary = new RemotePushSummaryAccumulator(
    () => this.startedBridges.get('main')?.getChatInterest(),
    (summary) => {
      try {
        const { session } = this.options;
        const relayQueuedBytes = this.options.relayQueuedBytes?.();
        // What this session and the process hold, beside what it forwarded,
        // so a later out-of-memory crash shows where the bytes were (CAN-8954).
        const memory = process.memoryUsage();
        const remotePushSummary: RemotePushSummary = {
          ...summary,
          transport: {
            // A session the re-send cap closed reports what it held then.
            ...(session.heldAtOverflow ?? {
              state: session.state,
              heldBytes: session.heldBytes,
            }),
            ...(relayQueuedBytes === undefined ? {} : { relayQueuedBytes }),
          },
        };
        getObservabilityService().recordAppDiagnostic({
          version: 1,
          timestamp: new Date().toISOString(),
          kind: 'remote_push_summary',
          remotePushSummary,
          mainHeapUsedBytes: memory.heapUsed,
          mainRssBytes: memory.rss,
          mainExternalBytes: memory.external,
          mainArrayBufferBytes: memory.arrayBuffers,
        });
      } catch {
        // A best-effort local diagnostic cannot hold a remote session open.
      }
    },
    // The request summary reports with the push summary's windows.
    ({ closing, recorded }) => {
      if (closing) this.requestSummary.close({ keepLastWindow: recorded });
      else this.requestSummary.flushWindow();
    },
  );
  private compatible = false;
  /**
   * A desktop controller in one-window mode (CAN-7758): served only the
   * reviewed one-window channels on its main surface, none of the session
   * methods that stay with the separate window. Fixed by the session's first
   * accepted hello; a later hello in the other mode is refused.
   */
  private oneWindow = false;
  private exactWorktreeBaseBranch = false;
  /** The controller parses `reason` in a secret-request.settle result. */
  private secretSettleReason = false;
  private codexPersistentEffort = false;
  /** The controller reads `refusedSend` in a send's result (CAN-8169). */
  private sendRefusal = false;
  /** The controller sent a valid hello, whatever its protocol. */
  private greeted = false;
  /** The latest hello announced expiries on core calls (CAN-4182). */
  private expiries = false;
  /**
   * The operations the latest hello listed, when it declared `coreCalls`:
   * their channels are refused to this session (CAN-8398 2b).
   */
  private coreCallOperations: ReadonlySet<string> = new Set();
  private readonly clock: SessionClock;
  /** Each open core stream's close, by key, including ones still opening. */
  private readonly coreSubscriptions = new Map<string, () => void>();
  private readonly closedListeners = new Set<() => void>();
  /** Tasks this controller's own refresh has already polled (CAN-7778). */
  private readonly pullRequestRefreshed = new Set<string>();
  /**
   * Ends the session's forwarded core reads on a terminal close. A resumable
   * suspension holds the close, so its reads run on for the resume.
   */
  private readonly coreCalls = new AbortController();
  /** Counted as one of the controller's live sessions by the core access. */
  private attachedCore = false;
  private readonly urlWritebacks: ControllerUrlWritebacks;
  /** Made on the first `tunnel.open`; desktop controllers only. */
  private tunnels: TunnelStreamMux | null = null;
  /** The latest compatible hello advertised web preview to this controller. */
  private webPreviewNegotiated = false;
  /** A tunnel stream connected on this session, so it may hold preview bytes. */
  private carriedPreview = false;
  /**
   * A chat attachment picture was answered on this session (PM 262), so its
   * frames held for a resume may hold the picture's bytes.
   */
  private carriedAttachmentPreview = false;
  /** Set once this session's pairing is being removed (`stopAttachmentPreviews`). */
  private attachmentPreviewsStopped = false;

  constructor(private readonly options: HostSessionOptions) {
    this.clock = new SessionClock(options.clock);
    this.urlWritebacks = new ControllerUrlWritebacks(options.storedStartPages);
    this.rpc = new RpcPeer(options.session, {
      onRequest: (method: string, params: unknown): Promise<unknown> =>
        this.requestSummary.time(method, params, () =>
          this.handleRequest(method, params),
        ),
      onEvent: (name: string, payload: unknown): void =>
        this.handleEvent(name, payload),
    });
    this.rpc.onClose((reason) => this.handleClosed(reason));
    if (this.rpc.isClosed) this.pushSummary.close();
    else {
      this.options.core?.attach?.(this.controllerDeviceId);
      this.attachedCore = true;
      // Before the hello, so a picture stored while it is answered still
      // reaches the phone (CAN-10020).
      if (options.kind === 'mobile' && options.botImageChanges)
        this.unsubscribers.push(
          options.botImageChanges(() => this.cueBotIdentities()),
        );
    }
  }

  /**
   * Tells a phone to read its Bots' names and avatars again (`bots:changed`,
   * CAN-10020): the Orchestrator's from `bots:list` and its open Bot chat's
   * from `chat:get-state`. Only once its hello agreed a session; before that,
   * the phone's own read after its hello covers it.
   */
  cueBotIdentities(): void {
    if (
      this.closed ||
      !this.compatible ||
      !this.allows(IPC_CHANNELS.botsChanged)
    )
      return;
    this.forwardPush(IPC_CHANNELS.botsChanged, []);
  }

  get controllerDeviceId(): string {
    return this.options.session.peerDeviceId;
  }

  /** The pinned device this session is attributed to. */
  get attributedDeviceId(): string {
    return this.options.attributedDeviceId;
  }

  get kind(): DeviceKind {
    return this.options.kind;
  }

  /**
   * A one-window session: it has no App Advisor window, file dialog or
   * other controller window of its own, so host-initiated requests for
   * them must go to another session or stay on this computer.
   */
  get isOneWindow(): boolean {
    return this.oneWindow;
  }

  get supportsCodexPersistentEffort(): boolean {
    return this.codexPersistentEffort;
  }

  /** Whether the controller reads `refusedSend` in a send's result. */
  get readsSendRefusal(): boolean {
    return this.sendRefusal;
  }

  /**
   * Whether host-initiated window requests may come here: only once a
   * compatible hello confirmed the separate window per computer. A session
   * still waiting for its hello, possibly a reconnecting one-window session,
   * gets none, so those requests stay on this computer.
   */
  get servesControllerWindows(): boolean {
    return this.compatible && !this.oneWindow;
  }

  /** Refuses a host-initiated window request on a one-window session. */
  private assertControllerWindows(): void {
    if (this.oneWindow) {
      throw new RemoteControllerRefusedError(
        'A one-window session has no window for this request.',
      );
    }
  }

  /** Whether this controller's profile allows the channel. */
  private allows(channel: string): boolean {
    return (
      this.oneWindowAllows(channel) &&
      controllerMayUseChannel(
        this.options.kind,
        channel,
        this.options.disposition,
      )
    );
  }

  /** True unless this is a one-window session and the channel is off its list. */
  private oneWindowAllows(channel: string): boolean {
    return (
      !this.oneWindow ||
      oneWindowMayUseChannel(channel, this.options.disposition)
    );
  }

  /** {@link oneWindowAllows} for a call or send with these arguments. */
  private oneWindowAllowsInvoke(
    channel: string,
    args: readonly unknown[],
  ): boolean {
    return (
      !this.oneWindow ||
      oneWindowMayInvoke(channel, args, this.options.disposition)
    );
  }

  /**
   * {@link oneWindowAllows} for a send with these arguments: a one-window
   * session sends only read-only channels, since every call that changes
   * something is an invoke here and a send of one would get no reply.
   */
  private oneWindowAllowsSend(
    channel: string,
    args: readonly unknown[],
  ): boolean {
    return (
      !this.oneWindow ||
      oneWindowMaySend(channel, args, this.options.disposition)
    );
  }

  /**
   * Whether a call or send may name this controller surface. A one-window
   * session reaches the main surface only: it has no App Advisor window of
   * its own.
   */
  private allowsSurface(surface: RemoteSurface | undefined): boolean {
    return !this.oneWindow || surface === undefined || surface === 'main';
  }

  /** Whether this controller's profile allows the call with these arguments. */
  private allowsInvoke(channel: string, args: readonly unknown[]): boolean {
    return (
      this.oneWindowAllowsInvoke(channel, args) &&
      controllerMayInvoke(
        this.options.kind,
        channel,
        args,
        this.options.disposition,
        this.options.hostedProfile,
      )
    );
  }

  /**
   * {@link allowsInvoke} with the reason for a refusal
   * (`controllerInvokeDecision`).
   */
  private invokeDecision(
    channel: string,
    args: readonly unknown[],
  ): 'allow' | 'channel' | 'arguments' {
    if (!this.oneWindowAllowsInvoke(channel, args)) return 'channel';
    if (channelRoutedToCore(channel, this.coreCallOperations)) return 'channel';
    return controllerInvokeDecision(
      this.options.kind,
      channel,
      args,
      this.options.disposition,
      this.options.hostedProfile,
    );
  }

  /** Starts the main window's bridge and push forwarding. */
  start(): Promise<HostBridge> {
    return this.bridgeFor('main');
  }

  /**
   * The bridge for one controller window, started on first use once the
   * versions match. Its pushes go to that window only.
   */
  bridgeFor(surface: RemoteSurface): Promise<HostBridge> {
    const existing = this.bridges.get(surface);
    if (existing) return existing;
    if (!this.compatible) return Promise.reject(this.mismatchError());
    if (!this.allowsSurface(surface))
      return Promise.reject(
        new RemoteControllerRefusedError(
          'A one-window session has no window for this request.',
        ),
      );
    const forwarder = this.ensureForwarding();
    const startingBridge = this.options.createBridge(
      surface,
      this.exactWorktreeBaseBranch,
    );
    const bridge = startingBridge.then(
      (created) => {
        if (this.closed) {
          created.destroy();
          throw new RpcPublicError('The remote session ended.');
        }
        this.startedBridges.set(surface, created);
        // CAN-5823: a desktop controller's window behind this bridge serves
        // agent tools through its own lease, which ends with the bridge or
        // session. Mobile and browser controllers implement none of them,
        // and neither does a one-window session, whose list carries none of
        // the tools' channels.
        const webContentsId =
          this.options.kind === 'desktop' && !this.oneWindow
            ? created.window?.webContents.id
            : undefined;
        if (webContentsId !== undefined) {
          this.leasedWebContents.set(surface, webContentsId);
          openRemoteInterfaceLease({
            webContentsId,
            surface,
            controllerDeviceId: this.controllerDeviceId,
          });
        }
        this.unsubscribers.push(
          created.onPush((channel, args) =>
            forwarder.offer(channel, args, surface),
          ),
          // A bridge that dies (its renderer crashed) cannot be reused: end
          // the session, and the controller reconnects to a fresh one.
          created.onClosed(() => {
            if (webContentsId !== undefined) {
              this.leasedWebContents.delete(surface);
              endRemoteInterfaceLease(webContentsId);
            }
            this.close('protocol_error');
          }),
        );
        return created;
      },
      (error: unknown) => {
        this.close('protocol_error');
        throw error;
      },
    );
    bridge.catch(() => undefined);
    this.bridges.set(surface, bridge);
    return bridge;
  }

  /** A started bridge's hidden window; main sends to it to reach that window. */
  bridgeWindow(surface: RemoteSurface): BrowserWindow | null {
    return this.startedBridges.get(surface)?.window ?? null;
  }

  /** Asks the controller to show, create or hide its App Advisor window. */
  async requestAppAdvisorWindow(
    params: AppAdvisorWindowParams,
  ): Promise<AppAdvisorWindowStateParams> {
    this.assertControllerWindows();
    return AppAdvisorWindowStateParamsSchema.parse(
      await this.rpc.request(REMOTE_METHODS.appAdvisorWindow, params, {
        timeoutMs: APP_ADVISOR_WINDOW_TIMEOUT_MS,
      }),
    );
  }

  private ensureForwarding(): PushForwarder {
    if (this.forwarder) return this.forwarder;
    const forwarder = createPushForwarder(
      (channel, args, surface) => {
        if (!this.allows(channel)) return;
        // Composer requests stay on this computer's own window (CAN-7436).
        if (controllerPushWithheld(channel, args)) return;
        // A task's Activity pushes reach a one-window controller only for
        // that task's own ids, never a Bot's home or a synthetic scope.
        if (this.oneWindow && !oneWindowPushAllowed(channel, args)) return;
        this.forwardPush(
          channel,
          this.oneWindow ? [...oneWindowPushArgs(channel, args)] : args,
          surface,
        );
      },
      undefined,
      () => Array.from(this.bridges.keys()),
      () => this.pushSummary.duplicateDropped(),
    );
    this.forwarder = forwarder;
    // A first-party session hears none of them (`forwardPush`). Only a
    // session that forwards `terminal:output` keeps main reading every daemon
    // terminal's bytes (CAN-8072); a one-window, phone or browser session
    // never gets it, so it doesn't (CAN-9033).
    if (this.options.hostedProfile?.firstPartyClient === undefined)
      this.unsubscribers.push(
        this.options.mainWindowPushes.subscribe(
          (channel, args) => forwarder.offer(channel, args),
          { terminalOutput: this.allows(IPC_CHANNELS.terminalOutput) },
        ),
      );
    return forwarder;
  }

  private forwardPush(
    channel: string,
    args: unknown[],
    surface?: RemoteSurface,
  ): void {
    // A first-party session (the Slack worker, CAN-7604) polls its turn
    // status and reads its own transcripts; it never hears this computer's
    // pushes, which would carry every chat's events.
    if (this.options.hostedProfile?.firstPartyClient !== undefined) return;
    if (
      (channel === IPC_CHANNELS.chatEvent ||
        channel === IPC_CHANNELS.observabilityEvent) &&
      surface === undefined &&
      this.startedBridges.size > 1
    ) {
      for (const target of Array.from(this.startedBridges.keys())) {
        this.forwardPush(channel, args, target);
      }
      return;
    }
    const bridge = this.startedBridges.get(surface ?? 'main');
    const interest = bridge?.getChatInterest();
    // Learned before the interest filter, so a Bot chat's later result is
    // decided by its call even when this controller skipped the call.
    learnControllerBotMemoryPush(channel, args);
    if (controllerKindPushWithheld(this.options.kind, channel, args, interest))
      return;
    if (
      channel === IPC_CHANNELS.chatEvent &&
      bridge &&
      this.chatEventInterestFilter.shouldDrop(bridge, interest, args[0])
    )
      return;
    if (
      channel === IPC_CHANNELS.observabilityEvent &&
      shouldDropObservabilityEvent(interest, args[0])
    )
      return;
    // Dedup happens before projection, on the identity shared by the main
    // mirror and the bridge copies. Only the originating browser session
    // gets the token; all other controllers still get the legacy notice.
    let projectedArgs = controllerKindPushArgs(
      this.options.kind,
      channel,
      args,
    );
    if (channel === REMOTE_IPC_CHANNELS.installedItemsChanged) {
      projectedArgs = [];
      const correlation = readInstalledItemPushCorrelation(args[0]);
      if (
        this.options.kind === 'browser' &&
        correlation !== undefined &&
        Array.from(this.startedBridges.values()).some(
          (started) => started.window?.webContents.id === correlation.senderId,
        )
      ) {
        const notice: PluginInstallRefreshNotice = {
          installRefreshToken: correlation.installRefreshToken,
        };
        projectedArgs = [notice];
      }
    }
    // Bot memory stays on this computer (CAN-8201).
    projectedArgs = projectControllerBotMemoryPush(channel, projectedArgs);
    // So does host-only remote provenance (CAN-8335).
    const hostOnly = projectControllerHostOnly(
      projectedArgs,
      this.options.session.grant,
    );
    if (Array.isArray(hostOnly)) projectedArgs = hostOnly;
    // A live task's text stays on this computer too (CAN-9640).
    const urlArgs = projectPhoneChatPush(
      channel,
      this.options.kind,
      remoteLiveTaskPush(
        channel,
        projectControllerPush(channel, projectedArgs),
      ),
    );
    // A browser's sign-in text may be held back or split (its scrubber).
    const signInPushes =
      this.options.kind === 'browser'
        ? this.signInText.project(channel, urlArgs)
        : null;
    if (signInPushes !== null) {
      for (const [pushChannel, pushArgs] of signInPushes)
        this.sendPush(pushChannel, pushArgs, args, surface, interest);
      return;
    }
    this.sendPush(channel, urlArgs, args, surface, interest);
  }

  /** Sends one projected push to the controller and records it. */
  private sendPush(
    channel: string,
    urlArgs: unknown[],
    args: unknown[],
    surface: RemoteSurface | undefined,
    interest: ChatInterestDeclaration | undefined,
  ): void {
    let bytes = 0;
    const controllerArgs =
      this.options.kind === 'browser'
        ? projectBrowserPush(channel, urlArgs)
        : urlArgs;
    const accountArgs =
      this.options.kind !== 'desktop' &&
      channel === IPC_CHANNELS.accountProxyChanged
        ? controllerArgs.map(projectControllerAccountProxyStatus)
        : controllerArgs;
    const wireArgs = this.codexPersistentEffort
      ? accountArgs
      : accountArgs.map((arg) =>
          legacyPersistentEffortProjection(channel, arg),
        );
    const sent = this.rpc.notify(
      REMOTE_EVENTS.push,
      surface === undefined
        ? { channel, args: wireArgs }
        : { channel, args: wireArgs, surface },
      {
        onSerialized: (serializedBytes) => {
          bytes = serializedBytes;
        },
      },
    );
    if (sent)
      this.pushSummary.forwarded(channel, args, bytes, interest ?? null);
  }

  close(reason: SessionCloseReason): void {
    this.withoutPreviewResume();
    // Revoked (a delegation lapsed): what waits to be sealed never leaves.
    if (reason === 'revoked') {
      this.withoutAttachmentPreviewResume();
      this.options.session.discardUnsent();
    }
    this.rpc.close(reason);
  }

  /**
   * Whether a tunnel stream ever connected on this session, through any
   * dialer it was given, so its re-send buffer may hold preview bytes.
   */
  get carriedPreviewData(): boolean {
    return this.carriedPreview;
  }

  /**
   * Ends the session after web preview was revoked while it carried
   * preview, so it can never resume: the sealed frames it holds for a
   * resume, which may include preview bytes, are dropped rather than
   * replayed, and it closes. The controller is not told to stay away, so it
   * reconnects, and its fresh hello no longer offers preview. If the close
   * is lost, the controller's resume is refused all the same. Frames already
   * handed to the relay before the revocation still drain (see the
   * protocol's "Revoking preview"); events and requests still waiting to be
   * deflated and sealed are dropped.
   */
  endWithoutResume(): void {
    if (this.closed) return;
    this.options.session.setResumeNegotiated(false);
    this.options.session.discardUnsent();
    this.rpc.close('closed');
  }

  /**
   * Ends the session on purpose and tells the controller not to come back.
   * Events and requests still waiting to be deflated and sealed are dropped
   * first, so none accepted before the ending leaves after it; replies to
   * the controller's requests, such as `pair.revoke`'s, still go first.
   */
  end(reason: RemoteSessionEndReason): void {
    if (this.closed) return;
    this.withoutPreviewResume();
    // Disconnect keeps the phone paired and allowed to see its pictures, so
    // a suspended one still resumes to read its ending and stays away.
    if (reason === 'revoked') this.withoutAttachmentPreviewResume();
    this.options.session.discardUnsent();
    this.rpc.notify(REMOTE_EVENTS.ended, { reason });
    this.rpc.close('revoked');
  }

  /**
   * A session that carried preview closes without lingering for a resume:
   * its held frames may include preview bytes, which a resume would replay
   * after preview is revoked. A connected controller still gets the close
   * (and any ending); a suspended one is refused its resume and reconnects,
   * as after any refused resume. Every close this session starts comes
   * through here first, since only `RpcPeer.close` lingers; the RPC peer's
   * own closes (a timeout, a malformed message) close outright.
   */
  private withoutPreviewResume(): void {
    if (this.carriedPreview) this.options.session.setResumeNegotiated(false);
  }

  /**
   * Stops chat attachment pictures at the authority change itself, before
   * the session ends (PM 262, CAN-8364): a controller that revokes its own
   * pairing gets its `pair.revoke` reply first and its ending only once the
   * removal is saved. From now on a picture is never handed to the session
   * (the request is answered `unavailable`), one waiting to be sealed is
   * dropped and none is sealed later (`SecureSession.revokeRevocable`), and
   * a session that already sent one drops the frames it holds for a resume.
   * Other replies, `pair.revoke`'s among them, events and requests go on as
   * before until the ending.
   */
  stopAttachmentPreviews(): void {
    if (this.closed) return;
    this.attachmentPreviewsStopped = true;
    this.options.session.revokeRevocable();
    this.withoutAttachmentPreviewResume();
  }

  /**
   * An ending or revoked session that answered a chat attachment picture
   * (PM 262) drops the frames it holds for a resume, which may hold the
   * picture's bytes, as {@link withoutPreviewResume} does for web preview.
   * Every other session's endings keep their resume behavior.
   */
  private withoutAttachmentPreviewResume(): void {
    if (this.carriedAttachmentPreview)
      this.options.session.setResumeNegotiated(false);
  }

  /** Shows a handler's file dialog on the controlling computer. */
  async showOpenDialog(params: DialogOpenParams): Promise<DialogOpenResult> {
    this.assertControllerWindows();
    const result = DialogOpenResultSchema.parse(
      await this.rpc.request(REMOTE_METHODS.dialogOpen, params, {
        timeoutMs: null,
      }),
    );
    return result;
  }

  /**
   * Opens an account proxy sign-in page in the controller's browser, which
   * catches the redirect and sends it back with
   * `account-proxy.sign-in.callback`.
   */
  async openAccountProxySignIn(
    params: AccountProxySignInOpenParams,
  ): Promise<void> {
    if (!this.compatible) throw this.mismatchError();
    await this.rpc.request(REMOTE_METHODS.accountProxySignInOpen, params);
  }

  /** Tells the controller to stop listening for that sign-in. */
  endAccountProxySignIn(state: string): void {
    if (this.closed) return;
    this.rpc.notify(REMOTE_EVENTS.accountProxySignInEnded, { state });
  }

  /**
   * Opens an MCP sign-in page in the controller's browser, which catches the
   * redirect and sends it back with `mcp.oauth.sign-in.callback` on this
   * session (CAN-7788).
   */
  async openMcpSignIn(params: McpSignInOpenParams): Promise<void> {
    if (!this.compatible) throw this.mismatchError();
    if (!this.servesMcpSignIn)
      throw new RpcPublicError(
        'That computer can’t open this sign-in. Update it and try again.',
      );
    await this.rpc.request(REMOTE_METHODS.mcpSignInOpen, params, {
      timeoutMs: MCP_SIGN_IN_OPEN_TIMEOUT_MS,
    });
  }

  /** Tells the controller to stop catching that MCP sign-in's redirect. */
  endMcpSignIn(state: string): void {
    if (this.closed) return;
    this.rpc.notify(REMOTE_EVENTS.mcpSignInEnded, { state });
  }

  /** Whether this session's controller may start MCP sign-ins here. */
  private get servesMcpSignIn(): boolean {
    return (
      this.options.completeMcpSignIn !== undefined &&
      this.options.kind === 'desktop' &&
      !this.oneWindow
    );
  }

  /** Called once when the session closes; at once if it already has. */
  onClosed(listener: () => void): () => void {
    if (this.closed) {
      listener();
      return () => undefined;
    }
    this.closedListeners.add(listener);
    return () => this.closedListeners.delete(listener);
  }

  /** Ends the session if the controller lost its authorization. */
  private ensureAuthorized(): boolean {
    if (this.options.isAuthorized()) return true;
    this.end('revoked');
    return false;
  }

  private async handleRequest(
    method: string,
    params: unknown,
  ): Promise<unknown> {
    if (!this.ensureAuthorized()) {
      throw new RpcPublicError(
        'This computer no longer allows remote control.',
      );
    }
    // A first-party session (Slack) only negotiates and invokes its
    // Orchestrator calls; it never revokes the hosted pairing it rides on.
    if (
      this.options.hostedProfile?.firstPartyClient !== undefined &&
      method !== REMOTE_METHODS.hello &&
      method !== REMOTE_METHODS.invoke
    )
      throw new UnknownRemoteMethodError(method);
    switch (method) {
      case REMOTE_METHODS.hello:
        return this.handleHello(params);
      case REMOTE_METHODS.invoke: {
        if (!this.compatible) throw this.mismatchError();
        const invoked = InvokeRequestParamsSchema.parse(params);
        const { channel, surface, installRefreshToken, expiry } = invoked;
        // Reassigned only by an Orchestrator read routed to a Bot (CAN-9804).
        let args = invoked.args;
        if (!this.allowsSurface(surface))
          throw new RemoteChannelUnavailableError(channel);
        const decision = this.invokeDecision(channel, args);
        // A browser's refused value is not a missing channel: only the
        // latter reads as an older computer (CAN-6718 review W1).
        if (decision === 'arguments')
          throw new RemoteArgumentsRefusedError(channel);
        if (decision !== 'allow')
          throw new RemoteChannelUnavailableError(channel);
        const refusal = controllerInvokeRefusal(channel, args);
        if (refusal !== undefined)
          throw new RemoteControllerRefusedError(refusal);
        this.gateInvokeExpiry(expiry);
        if (this.refusesPersistentEffort(channel, args[0]))
          throw new RemoteControllerRefusedError(
            LEGACY_PERSISTENT_EFFORT_REFUSAL,
          );
        if (this.servesHostedChat(channel)) {
          return this.dispatchHostedChat(channel, args[0]);
        }
        if (this.servesTurnStatus(channel)) {
          const orchestrator =
            this.options.kind === 'hosted'
              ? this.options.hostedOrchestrator
              : undefined;
          if (!orchestrator) throw new RemoteChannelUnavailableError(channel);
          return orchestrator.turnStatus(args[0]);
        }
        if (channel === IPC_CHANNELS.appAdvisorSlackRelevance) {
          const orchestrator =
            this.options.kind === 'hosted'
              ? this.options.hostedOrchestrator
              : undefined;
          if (orchestrator?.relevance === undefined)
            throw new RemoteChannelUnavailableError(channel);
          return orchestrator.relevance(args[0]);
        }
        if (
          this.options.kind === 'mobile' &&
          channel === REMOTE_IPC_CHANNELS.botsList
        )
          return this.phoneBotList();
        if (this.servesWorkflowWebhook(channel)) {
          const serve =
            this.options.kind === 'hosted' &&
            this.options.hostedProfile?.firstPartyClient === 'webhook-workflow'
              ? this.options.hostedWorkflowWebhooks
              : undefined;
          if (!serve) throw new RemoteChannelUnavailableError(channel);
          return serve(channel, args[0]);
        }
        if (this.servesBotTriggers(channel)) {
          // Served here, never through the bridge, and only to a
          // `bot-triggers` session.
          const serve =
            this.options.kind === 'hosted' &&
            this.options.hostedProfile?.firstPartyClient === 'bot-triggers'
              ? this.options.hostedBotTriggers
              : undefined;
          if (!serve) throw new RemoteChannelUnavailableError(channel);
          return serve(args[0]);
        }
        const orchestratorRead = await this.orchestratorReadArgs(channel, args);
        if (orchestratorRead === null)
          throw new RemoteChannelUnavailableError(channel);
        args = orchestratorRead;
        if (!this.exactWorktreeBaseBranch)
          assertLegacyWorktreeBaseRequest(channel, args[0]);
        // A paired task's pull request refresh queues this computer's poll
        // at most once per task per window (CAN-7778).
        // A paired task's refresh queues this computer's poll at most once per
        // task per window, except a controller's first refresh of that task:
        // a view it opens gets that poll, as a local one would, whatever
        // another controller polled or was pushed (CAN-7778).
        const refreshTask = pairedPullRequestRefreshTask(channel, args);
        if (this.oneWindow && refreshTask !== null) {
          if (
            pairedPullRequestRefreshThrottled(channel, args) &&
            this.pullRequestRefreshed.has(refreshTask)
          )
            return undefined;
          rememberPairedRefresh(this.pullRequestRefreshed, refreshTask);
        }
        const bridge = await this.bridgeFor(surface ?? 'main');
        // The browser still sends exactly three IPC arguments. A fourth
        // value exists only on this host's private Electron bridge hop and
        // can only be set from the admitted browser invoke envelope.
        const bridgeArgs =
          channel !== REMOTE_IPC_CHANNELS.pluginsInstallPlugin
            ? args
            : this.options.kind === 'browser' &&
                installRefreshToken !== undefined
              ? [...args, installRefreshToken]
              : args.slice(0, 3);
        const delivered = await this.invokeWithStoredUrls(
          bridge,
          surface ?? 'main',
          channel,
          bridgeArgs,
        ).catch((error: unknown) => {
          throw this.options.kind === 'browser'
            ? browserInvokeRejection(channel, error)
            : error;
        });
        // Bot memory stays on this computer (CAN-8201), and so does a live
        // task's text (CAN-9640).
        const urlResult = projectControllerResult(
          channel,
          // Host-only remote provenance stays here too (CAN-8335).
          projectControllerHostOnly(
            await projectControllerBotMemoryResult(
              channel,
              args,
              delivered,
              hostBotMemoryReads(bridge),
            ),
            this.options.session.grant,
          ),
        );
        // A phone's display-only Bot identity for the chat, and its chat
        // reads within what it reads at once (CAN-10193).
        const textless = projectPhoneChatReply(
          channel,
          this.options.kind,
          args,
          await projectControllerBotIdentity(
            channel,
            this.options.kind,
            args,
            remoteLiveTaskResult(channel, urlResult),
            this.options.chatBotIdentity,
            this.botIdentityExtras(),
          ),
        );
        const projected =
          this.options.kind === 'browser'
            ? projectBrowserResult(channel, textless)
            : textless;
        // A workflow agent's transcript, and a background process's output
        // (CAN-8752), also leave without their agent secret values, once
        // their Bot memory is out (CAN-9286); none of a chat whose values
        // were forgotten (CAN-9622).
        // A one-window session's chat closed during the screening wait
        // hands over nothing either.
        const stillServed = (): Promise<boolean> =>
          this.oneWindow
            ? requestNamesLiveChat(args[0])
            : Promise.resolve(true);
        const result =
          channel === IPC_CHANNELS.activityReadChatWorkflowAgentTranscript
            ? await secretSafeAgentTranscript(
                projected,
                stillServed,
                args[0] ?? null,
                this.options.kind === 'desktop' && this.oneWindow,
              )
            : channel === IPC_CHANNELS.activityReadTaskOutput
              ? await secretSafeTaskOutput(
                  projected,
                  stillServed,
                  args[0] ?? null,
                  this.options.kind === 'desktop' && this.oneWindow,
                )
              : projected;
        if (
          channel === IPC_CHANNELS.chatReadAttachmentPreview &&
          carriesPictureBytes(result)
        ) {
          // Only a reply that carries the picture's bytes is marked: a
          // revocation drops it while it still waits to be sealed, and the
          // frames held for a resume once sealed. After this session's
          // pairing started to be removed, no picture is handed over.
          if (this.attachmentPreviewsStopped)
            return { ok: false, reason: 'unavailable' };
          this.carriedAttachmentPreview = true;
          return new RpcDiscardableReply(result);
        }
        if (
          channel === IPC_CHANNELS.chatReadVisual ||
          channel === IPC_CHANNELS.chatReadToolOutput ||
          channel === IPC_CHANNELS.chatReadImageBlock ||
          channel === IPC_CHANNELS.chatReadDelegationPage ||
          channel === IPC_CHANNELS.chatReadDelegationContent ||
          channel === IPC_CHANNELS.chatReadDelegationBlocks ||
          channel === IPC_CHANNELS.managedDelegationTranscript ||
          channel === IPC_CHANNELS.managedDelegationTranscriptPage ||
          channel === IPC_CHANNELS.activityReadChatWorkflowAgentTranscript ||
          channel === IPC_CHANNELS.activityReadTaskOutput ||
          channel === IPC_CHANNELS.fileReadRange
        ) {
          // A chat visual's bytes (CAN-9383), a tool result's full output
          // page (CAN-9497), a chat's saved image (CAN-9186), a delegated
          // agent's transcript (CAN-9185), a workflow agent's transcript
          // (CAN-9286), a background process's output (CAN-8752) and a
          // phone's file download range are revocable as a picture's are:
          // once this session's pairing started to be removed, none is
          // handed over, and one waiting to be sealed is dropped.
          if (this.attachmentPreviewsStopped)
            throw new RemoteChannelUnavailableError(channel);
          this.carriedAttachmentPreview = true;
          return new RpcDiscardableReply(result);
        }
        return this.options.kind !== 'desktop' &&
          channel === IPC_CHANNELS.accountProxyStatus
          ? projectControllerAccountProxyStatus(result)
          : this.codexPersistentEffort
            ? result
            : legacyPersistentEffortProjection(channel, result);
      }
      case REMOTE_METHODS.pairRevoke: {
        const revoke = this.options.revokeOwnPairing;
        if (!revoke) throw new UnknownRemoteMethodError(method);
        PairRevokeParamsSchema.parse(params);
        await revoke();
        this.urlWritebacks.clear();
        const result: PairRevokeResult = { revoked: true };
        return result;
      }
      case REMOTE_METHODS.uploadPut: {
        if (!this.compatible) throw this.mismatchError();
        this.assertUploadProfile(method);
        const { fileName, bytes } = UploadPutParamsSchema.parse(params);
        const path = await this.options.uploads.put(
          this.controllerDeviceId,
          fileName,
          bytes,
        );
        return { path };
      }
      case REMOTE_METHODS.fileRead:
        if (!this.compatible) throw this.mismatchError();
        this.assertDesktopProfile(method);
        return this.options.readFile(FileReadParamsSchema.parse(params));
      case REMOTE_METHODS.previewHtmlFile: {
        const serve = this.options.serveHtmlFile;
        if (!serve) throw new UnknownRemoteMethodError(method);
        if (!this.compatible) throw this.mismatchError();
        this.assertDesktopProfile(method);
        // Only a controller this hello offered preview to, while preview is
        // still allowed: the same gate as its tunnel streams.
        if (
          !this.webPreviewNegotiated ||
          this.options.webPreview?.allowed() !== true
        )
          throw new RemoteControllerRefusedError(
            `"${method}" is not available to this controller.`,
          );
        return serve(
          this.controllerDeviceId,
          PreviewHtmlFileParamsSchema.parse(params),
        );
      }
      case REMOTE_METHODS.accountProxySignInCallback: {
        const complete = this.options.completeAccountProxySignIn;
        if (!complete) throw new UnknownRemoteMethodError(method);
        if (!this.compatible) throw this.mismatchError();
        this.assertDesktopProfile(method);
        await complete(
          this.controllerDeviceId,
          AccountProxySignInCallbackParamsSchema.parse(params),
        );
        return { accepted: true };
      }
      case REMOTE_METHODS.mcpSignInCallback: {
        const complete = this.options.completeMcpSignIn;
        if (!complete) throw new UnknownRemoteMethodError(method);
        if (!this.compatible) throw this.mismatchError();
        if (!this.servesMcpSignIn)
          throw new RemoteControllerRefusedError(
            `"${method}" is not available to this controller.`,
          );
        return complete(
          { controllerDeviceId: this.controllerDeviceId, session: this },
          McpSignInCallbackParamsSchema.parse(params),
        );
      }
      case REMOTE_METHODS.coreCall: {
        const core = this.requireCore(method);
        const request = CoreCallParamsSchema.parse(params);
        const gate = this.gateCore(request);
        if ('ok' in gate) return gate;
        return core.call(
          this.controllerDeviceId,
          request.operation,
          request.version,
          request.params,
          {
            kind: this.options.kind,
            signal: this.coreCalls.signal,
            ...gate,
          },
        );
      }
      case REMOTE_METHODS.coreSubscribe: {
        const core = this.requireCore(method);
        const request = CoreSubscribeParamsSchema.parse(params);
        const gate = this.gateCore(request);
        if ('ok' in gate) return gate;
        // Only desktop controllers are served a stream (core.update.events).
        if (this.options.kind !== 'desktop')
          return {
            ok: false,
            error: {
              kind: 'capability_unavailable',
              message: `This computer does not stream ${request.operation} to this controller.`,
              retry: { kind: 'never' },
            },
          };
        return this.subscribeCore(core, request);
      }
      case REMOTE_METHODS.sessionClock:
        this.requireCore(method);
        return this.clock.read();
      case REMOTE_METHODS.coreUnsubscribe: {
        this.requireCore(method);
        const { subscriptionKey } = CoreUnsubscribeParamsSchema.parse(params);
        this.coreSubscriptions.get(subscriptionKey)?.();
        this.coreSubscriptions.delete(subscriptionKey);
        return { closed: true };
      }
      case REMOTE_METHODS.secretRequestSettle:
        return this.settleSecretRequest(method, params);
      case REMOTE_METHODS.tunnelOpen:
        if (!this.compatible) throw this.mismatchError();
        this.assertDesktopProfile(method);
        return this.tunnelMux().serveOpen(params);
      default:
        throw new UnknownRemoteMethodError(method);
    }
  }

  /**
   * A paired person's answer to a RequestSecrets form. Only browser and
   * mobile controllers, whose kind the relay authenticated, are served:
   * hosted agents never provide secrets, and a desktop controller answers in
   * its own window's form. The values are never logged, and a malformed
   * request is refused without echoing what it carried.
   */
  private async settleSecretRequest(
    method: string,
    params: unknown,
  ): Promise<SecretRequestSettleResult> {
    const port = this.options.secretRequests;
    if (!port) throw new UnknownRemoteMethodError(method);
    if (!this.compatible) throw this.mismatchError();
    const kind = this.options.kind;
    if (!servesSecretRequests(kind))
      throw new RemoteControllerRefusedError(
        `"${method}" is not available to this controller.`,
      );
    const request = SecretRequestSettleParamsSchema.safeParse(params);
    if (!request.success)
      return { accepted: false, error: 'Check the secrets and try again.' };
    const answer = request.data;
    // The same validation, person-only and first-answer-wins rules as the
    // local form: the port is that form's own settlement. No scope is
    // accepted, so a paired answer is kept for the chat only.
    const result =
      answer.action === 'provide'
        ? await port.submit(
            {
              requestId: answer.requestId,
              values: answer.values,
              useHeld: answer.useHeld,
            },
            kind,
          )
        : await port.decline(answer.requestId, kind);
    return {
      accepted: result.accepted,
      ...(result.error === undefined ? {} : { error: result.error }),
      ...(result.reason !== undefined && this.secretSettleReason
        ? { reason: result.reason }
        : {}),
    };
  }

  /**
   * `REMOTE_CORE_OPERATIONS` need only a valid hello: their own versions are
   * the contract, so a controller on another protocol is still served them.
   * Anything beyond them also meets `gateCore`.
   */
  private requireCore(method: string): RemoteCoreAccess {
    const core = this.options.core;
    if (!core) throw new UnknownRemoteMethodError(method);
    if (!this.greeted) throw this.mismatchError();
    // Every desktop controller, one-window mode included: below the floor
    // these are all it is served, so the newer side can update the older.
    // A browser controller is served only gated reads, after a compatible
    // hello (CAN-8398 1a).
    if (
      this.options.kind !== 'desktop' &&
      !(this.options.kind === 'browser' && this.compatible)
    ) {
      throw new RemoteControllerRefusedError(
        `"${method}" is not available to this controller.`,
      );
    }
    return core;
  }

  /**
   * The per-call gate (CAN-4182): a core call or stream beyond
   * `REMOTE_CORE_OPERATIONS` needs a compatible hello that announced
   * expiries, and an expiry on this session's current clock generation that
   * has not passed. Checked before dispatch, so a delivery the relay held or
   * a resume replayed past its expiry is refused, never run. Nothing is
   * dispatched, so a refused call is safe to resend. A call that passes runs
   * until its expiry or the host default deadline, whichever comes first.
   */
  /**
   * A paired window's call expiry (CAN-9276): one already past on the
   * session clock, or stamped on an earlier clock generation, is refused as a
   * timeout before any handler runs, so the controller may resend it.
   */
  private gateInvokeExpiry(
    expiry: { at: number; generation: number } | undefined,
  ): void {
    if (!expiry) return;
    const clock = this.clock.read();
    if (expiry.generation !== clock.generation || expiry.at <= clock.reading)
      throw new RpcPublicError(
        'The call expired before this computer could run it.',
        'timeout',
      );
  }

  private gateCore(
    request: CoreCallParams,
  ): Extract<CoreCallResult, { ok: false }> | { deadlineAt?: string } {
    // Own keys only: a name like `toString` must not skip the gate.
    if (
      Object.prototype.hasOwnProperty.call(
        REMOTE_CORE_OPERATIONS,
        request.operation,
      )
    )
      return {};
    if (!this.compatible || !this.expiries)
      return gateRefusal(
        'failed_precondition',
        REMOTE_CORE_GATE_CODES.controllerIncompatible,
        'Update Canopy on the controlling computer to use this.',
      );
    const { expiry } = request;
    if (!expiry)
      return gateRefusal(
        'invalid_argument',
        REMOTE_CORE_GATE_CODES.expiryRequired,
        'The call carries no expiry.',
      );
    const clock = this.clock.read();
    if (expiry.generation !== clock.generation)
      return gateRefusal(
        'failed_precondition',
        REMOTE_CORE_GATE_CODES.staleClock,
        "The call's expiry was set on an earlier session clock.",
        { kind: 'after_refresh', resource: REMOTE_METHODS.sessionClock },
      );
    if (expiry.at <= clock.reading)
      return gateRefusal(
        'deadline_exceeded',
        REMOTE_CORE_GATE_CODES.deliveryExpired,
        'The call expired before this computer could run it.',
      );
    const budget = Math.min(
      expiry.at - clock.reading,
      REMOTE_CORE_DEFAULT_DEADLINE_MS,
    );
    return { deadlineAt: new Date(Date.now() + budget).toISOString() };
  }

  private async subscribeCore(
    core: RemoteCoreAccess,
    request: {
      subscriptionKey: string;
      operation: string;
      version: number;
      params: unknown;
    },
  ): Promise<unknown> {
    const { subscriptionKey } = request;
    if (this.coreSubscriptions.has(subscriptionKey)) {
      return {
        ok: false,
        error: {
          kind: 'already_exists',
          message: 'A stream with this key is already open.',
        },
      };
    }
    if (this.coreSubscriptions.size >= MAX_CORE_SUBSCRIPTIONS) {
      return {
        ok: false,
        error: {
          kind: 'resource_exhausted',
          message: 'Too many streams are open on this computer.',
        },
      };
    }
    // The key and its place under the limit are held while the stream
    // opens, so an overlapping request with the same key is refused. Closing
    // it meanwhile closes the stream as soon as it opens.
    let cancelled = false;
    let ended = false;
    const reservation = (): void => {
      cancelled = true;
    };
    // This stream's entry: the reservation, then the open stream's close.
    let entry = reservation;
    const release = (): void => {
      if (this.coreSubscriptions.get(subscriptionKey) === entry)
        this.coreSubscriptions.delete(subscriptionKey);
    };
    this.coreSubscriptions.set(subscriptionKey, entry);
    let settled = false;
    try {
      const opened = await core.subscribe(
        this.controllerDeviceId,
        request.operation,
        request.version,
        request.params,
        (frame) => {
          if (this.closed) return;
          // A stream unsubscribed while it opened no longer owns its key,
          // which a newer stream may use; its frames go nowhere.
          if (this.coreSubscriptions.get(subscriptionKey) !== entry) {
            if (isEndFrame(frame)) ended = true;
            return;
          }
          this.rpc.notify(REMOTE_EVENTS.coreEvent, { subscriptionKey, frame });
          if (!isEndFrame(frame)) return;
          // An ended stream frees its key at once, even before it finished
          // opening as a stale cursor's does, so the retry can reuse it.
          ended = true;
          release();
        },
      );
      settled = true;
      if (!opened.ok) {
        release();
        return opened;
      }
      if (this.closed || cancelled || ended) {
        opened.close();
        release();
        return { ok: true, result: null };
      }
      entry = opened.close;
      this.coreSubscriptions.set(subscriptionKey, entry);
      return { ok: true, result: null };
    } finally {
      if (!settled) release();
    }
  }

  /**
   * Identifies this computer. A controller on another protocol version gets
   * the answer so it can say which computer to update, but is never served;
   * one that predates the check cannot read it and is refused outright.
   */
  private handleHello(params: unknown): HelloResult {
    const hello: HelloResult = {
      ...this.options.hello(),
      appVersion: this.options.version.appVersion,
      version: this.options.version,
      ...(this.options.core && this.options.kind === 'desktop'
        ? {
            coreOperations: { ...this.options.core.operations },
            clock: this.clock.read(),
          }
        : {}),
      features: {
        ...HOST_FEATURES,
        ...(this.options.kind === 'browser'
          ? {
              archiveScheduleImpact: true,
              chatWorkflowRuns: true,
              chatWorkflowAgentTranscripts: true,
              planApprovalRevision: true,
              rootRelativeFiles: true,
              rootRelativeReferences: true,
            }
          : {}),
        ...(this.options.secretRequests &&
        servesSecretRequests(this.options.kind)
          ? { secretRequestSettle: true }
          : {}),
      },
    };
    const session = this.options.session;
    const parsed = HelloParamsSchema.safeParse(params);
    if (!parsed.success) {
      // A session that already said hello keeps its resume (CAN-7758).
      if (!this.greeted) session.setResumeNegotiated(false);
      throw this.mismatchError();
    }
    const decision = negotiateHello(
      parsed.data,
      this.options.kind,
      this.options.version,
    );
    // A session that already said hello refuses any later hello it would
    // not accept, before resume is touched, so the session that stays keeps
    // its resume (CAN-7758): a refused profile; a hello in the other mode,
    // since one without one-window mode would widen the session to the full
    // tunnel and one that adds it would leave the full session's bridges and
    // leases in place; and an incompatible hello on an admitted one-window
    // session, rather than keeping it serving under a negotiation it lost.
    if (this.greeted) {
      if (decision.outcome === 'refused')
        throw new RemoteControllerRefusedError(decision.reason);
      if (
        this.oneWindow !== decision.oneWindow ||
        (this.oneWindow &&
          this.compatible &&
          decision.outcome === 'incompatible')
      )
        throw new RemoteControllerRefusedError(
          'The controller profile does not match this session.',
        );
    }
    // Resume only a session this computer serves, and only when offered.
    const resume =
      decision.outcome === 'compatible' &&
      session.purpose === 'control' &&
      (parsed.data.transport?.resume ?? 0) >= REMOTE_TRANSPORT_RESUME_VERSION;
    // Before the answer is sealed, so every frame from here on is held.
    session.setResumeNegotiated(resume);
    if (decision.outcome === 'refused') {
      throw new RemoteControllerRefusedError(decision.reason);
    }
    this.oneWindow = decision.oneWindow;
    // A re-hello cannot change the policy of bridges already in this session.
    if (!this.greeted)
      this.codexPersistentEffort =
        decision.outcome === 'compatible' &&
        (this.options.kind === 'desktop' || this.options.kind === 'browser') &&
        parsed.data.codexPersistentEffort === true;
    this.greeted = true;
    // Before the early return, so a re-hello the host is incompatible with
    // leaves no earlier expiry negotiation behind.
    this.expiries =
      decision.outcome === 'compatible' && parsed.data.expiries === true;
    this.coreCallOperations = new Set();
    if (decision.outcome === 'incompatible') return hello;
    if (this.options.core && this.options.kind === 'browser') {
      hello.coreOperations = { ...REMOTE_BROWSER_CORE_OPERATIONS };
      hello.clock = this.clock.read();
    }
    if (parsed.data.coreCalls === true)
      this.coreCallOperations = new Set(
        Object.keys(hello.coreOperations ?? {}),
      );
    if (this.oneWindow && hello.features)
      hello.features.oneWindow = {
        // Without file owners, as on Windows, every background output read
        // is refused, so the host doesn't offer it (CAN-8752).
        capabilities: ONE_WINDOW_CAPABILITIES.filter(
          (capability) =>
            capability !== 'backgroundOutput' ||
            typeof process.getuid === 'function',
        ),
      };
    if (!this.compatible) {
      // Desktop and browser (CAN-7437) controllers may agree the exact
      // catalogue; hosted agents and mobile keep the legacy short names.
      this.exactWorktreeBaseBranch =
        (this.options.kind === 'desktop' || this.options.kind === 'browser') &&
        parsed.data.exactWorktreeBaseBranch === true;
    }
    this.secretSettleReason = parsed.data.secretRequestSettleReason === true;
    this.sendRefusal =
      this.options.kind === 'desktop' &&
      parsed.data.version.protocolVersion >=
        DESKTOP_SEND_REFUSAL_MIN_PROTOCOL_VERSION;
    this.compatible = true;
    if (this.exactWorktreeBaseBranch && hello.features)
      hello.features.exactWorktreeBaseBranch = true;
    if (this.codexPersistentEffort && hello.features)
      hello.features.codexPersistentEffort = true;
    // This build serves Bot targets to desktop and browser controllers
    // (CAN-7400): the registry read, and Orchestrator operations addressed to
    // a Bot's project, which the same host-side Bot admission as a local
    // window refuses for an unknown Bot, Bots off, or a scope that is not
    // the Bot's own. Hosted sessions share `HOST_FEATURES` and never get it,
    // nor does a one-window session, whose reviewed list has no `bots:list`.
    // It also serves Archive and Unarchive of a custom Bot (CAN-8299), which
    // stop all of the Bot's activity first, under the same controller kinds.
    if (
      (this.options.kind === 'desktop' || this.options.kind === 'browser') &&
      !this.oneWindow &&
      hello.features
    ) {
      hello.features.bots = true;
      hello.features.botsArchive = true;
      // An agent's Slack interest terms and their removal (CAN-9847), for its
      // Slack tab, under the same controller kinds.
      hello.features.slackInterestTerms = true;
      // The organization's suggested Bots, for the web Bots list only
      // (CAN-9877).
      if (this.options.kind === 'browser') {
        hello.features.suggestedBots = true;
        // A custom Bot's triggers, read only, for the web's Bot settings
        // (CAN-10466).
        hello.features.botTriggers = true;
        // ...and its schedules (CAN-10512).
        hello.features.botSchedules = true;
        // ...and a Bot's work record, for its read-only Work panel.
        hello.features.botWork = true;
      }
    }
    // A desktop window may start MCP sign-ins here, which open in its own
    // browser (CAN-7788); a one-window session has no window for them.
    if (this.servesMcpSignIn && hello.features) hello.features.mcpSignIn = true;
    // An import's origin chat and already-tracked mode (CAN-9225), on the
    // full tunnel: a one-window session has no tracked-plans:import.
    if (this.options.kind === 'desktop' && !this.oneWindow && hello.features)
      hello.features.planImportInstruction = true;
    // A browser's typed send may ask to steer the turn it saw running
    // (CAN-10289); the queue here decides as for a send typed on this
    // computer. Its controller leaves the request out toward a host without
    // this. A one-window session negotiates it as `steerIntent`.
    if (this.options.kind === 'browser' && hello.features)
      hello.features.chatSendSteerIntent = true;
    // Voice calls need the controller's device as the microphone and
    // speaker: a phone's call (CAN-8470) or web Remote Control's voice mode
    // (CAN-8620). Only mobile and browser sessions hear about them, and only
    // while this computer serves them.
    if (
      (this.options.kind === 'mobile' || this.options.kind === 'browser') &&
      hello.features &&
      voiceCallServed()
    )
      hello.features.voiceCall = true;
    // A phone names the Orchestrator and draws its avatar as the person
    // set them here (CAN-10102, CAN-10020); browsers and desktops read them
    // from the Bot registry.
    if (this.options.kind === 'mobile') {
      const orchestratorName = this.readOrchestratorName();
      if (orchestratorName !== undefined)
        hello.orchestratorName = orchestratorName;
      const orchestratorGlyph = orchestratorHelloGlyph(
        this.options.chatBotIdentity,
      );
      if (orchestratorGlyph !== undefined)
        hello.orchestratorGlyph = orchestratorGlyph;
    }
    this.webPreviewNegotiated = this.offersWebPreview(parsed.data);
    if (this.webPreviewNegotiated && hello.features) {
      hello.features.webPreview = {
        version: REMOTE_TUNNEL_VERSION,
        maxStreams: this.options.tunnelMaxStreams ?? TUNNEL_MAX_STREAMS,
        initialWindowBytes: TUNNEL_INITIAL_WINDOW_BYTES,
        // LAN preview is CAN-7686.
        lan: false,
      };
    }
    // Warm the bridge so the controller's first calls do not wait for it.
    this.start().catch((error: unknown) => this.options.onBridgeError?.(error));
    return resume
      ? { ...hello, transport: { resume: REMOTE_TRANSPORT_RESUME_VERSION } }
      : hello;
  }

  /**
   * A phone's `bots:list`: the Orchestrator and its Primary chat ID, which
   * Home opens, and how the phone names and draws it
   * (`PhoneOrchestratorIdentity`, CAN-10020), then the custom Bots the
   * phone lists under Agents (`PhoneCustomBot`), each with its Primary
   * chat ID, name and avatar. It never reaches the registry handler, so a
   * phone reads no other Bot field and starts no Primary repair. A failed
   * Orchestrator Primary read throws, so the phone reports it instead of
   * opening a new chat; a failed identity or custom Bot read sends an empty
   * identity or no custom Bots.
   */
  private async phoneBotList(): Promise<{
    bots: (Pick<BotRecord, 'botId' | 'primaryChatId'> | PhoneCustomBot)[];
    orchestrator: PhoneOrchestratorIdentity;
  }> {
    const extras = this.botIdentityExtras();
    const [primaryChatId, orchestrator, customBots] = await Promise.all([
      this.options.orchestratorPrimaryChatId?.() ?? Promise.resolve(null),
      phoneOrchestratorIdentity(
        () => this.readOrchestratorName(),
        this.options.chatBotIdentity,
        extras,
      ),
      phoneCustomBots(
        this.options.customBots,
        this.options.chatBotIdentity,
        extras,
      ),
    ]);
    return {
      bots: [{ botId: APP_ADVISOR_BOT_ID, primaryChatId }, ...customBots],
      orchestrator,
    };
  }

  private botIdentityExtras(): ControllerBotIdentityExtras {
    return {
      ...(this.options.botImageUrl
        ? { imageUrl: this.options.botImageUrl }
        : {}),
      ...(this.options.refreshBotRegistry
        ? { refresh: this.options.refreshBotRegistry }
        : {}),
    };
  }

  /** No name, rather than a failed hello, when the registry can't be read. */
  private readOrchestratorName(): string | undefined {
    try {
      return this.options.orchestratorName?.();
    } catch {
      return undefined;
    }
  }

  /** A hosted session's chat dispatch, which this computer serves itself. */
  /**
   * Main's answer to a controller's call, the call's start page URLs merged
   * with the stored ones first (CAN-7082).
   */
  private async invokeWithStoredUrls(
    bridge: HostBridge,
    surface: RemoteSurface,
    channel: string,
    args: readonly unknown[],
  ): Promise<unknown> {
    const sent = await this.urlWritebacks.merge(surface, channel, args);
    const load = this.urlWritebacks.begin(surface, channel);
    const delivered = await bridge.invoke(channel, [...sent]);
    this.urlWritebacks.record(surface, channel, sent, delivered, load);
    return delivered;
  }

  private refusesPersistentEffort(channel: string, payload: unknown): boolean {
    // The chat host, not the relay, resolves inherited routes and prompt text.
    return (
      !this.codexPersistentEffort &&
      requestsCodexPersistentEffort(channel, payload, { classifyPrompt: false })
    );
  }

  private servesHostedChat(channel: string): boolean {
    return (
      this.options.kind === 'hosted' && channel === IPC_CHANNELS.chatCommand
    );
  }

  /**
   * A first-party session's turn status read: Slack's name (CAN-7604) or the
   * neutral one (CAN-9004). This computer serves it itself and it never
   * reaches the bridge, so every other controller is refused it. The policy
   * already admitted it for this session's channel; `hostedOrchestrator`
   * reads that channel's entries only.
   */
  private servesTurnStatus(channel: string): boolean {
    return (
      channel === IPC_CHANNELS.appAdvisorSlackTurnStatus ||
      channel === IPC_CHANNELS.appAdvisorMessagingTurnStatus
    );
  }

  /**
   * A workflow webhook binding call. This computer serves it itself, only
   * for a `webhook-workflow` session, and it never reaches the bridge.
   */
  private servesWorkflowWebhook(channel: string): boolean {
    return WORKFLOW_WEBHOOK_CHANNEL_SET.has(channel);
  }

  /**
   * The cloud's Bot trigger call. This computer serves it itself, as an
   * invoke from a `bot-triggers` session only; it never reaches the bridge
   * (it has no main handler or preload method).
   */
  private servesBotTriggers(channel: string): boolean {
    return channel === BOT_TRIGGERS_DELIVER_CHANNEL;
  }

  /** A hosted transcript read in the Orchestrator project. */
  private namesOrchestrator(
    channel: string,
    args: readonly unknown[],
  ): boolean {
    const request = args[0];
    return (
      this.options.kind === 'hosted' &&
      channel === IPC_CHANNELS.chatGetTranscriptPage &&
      typeof request === 'object' &&
      request !== null &&
      Reflect.get(request, 'projectId') === APP_ADVISOR_PROJECT_ID
    );
  }

  /**
   * A Slack session reads only the transcripts of chats Slack sent to, in the
   * Slack conversations entries (CAN-7604); the policy already refused every
   * other hosted session and every other Orchestrator channel. Null refuses
   * the read; otherwise the arguments it goes on with: a Slack chat routed
   * to a custom Bot (CAN-9804) is read in that Bot's project, the only field
   * this changes. Any other call goes on as it came.
   */
  private async orchestratorReadArgs(
    channel: string,
    args: unknown[],
  ): Promise<unknown[] | null> {
    if (!this.namesOrchestrator(channel, args)) return args;
    const orchestrator = this.options.hostedOrchestrator;
    const request: unknown = args[0];
    const entryId: unknown = Reflect.get(Object(request), 'worktreeId');
    const chatId: unknown = Reflect.get(Object(request), 'chatId');
    if (
      orchestrator === undefined ||
      typeof entryId !== 'string' ||
      typeof chatId !== 'string'
    )
      return null;
    if (orchestrator.readProject === undefined)
      return (await orchestrator.readsChat(entryId, chatId)) ? args : null;
    const projectId = await orchestrator.readProject(entryId, chatId);
    if (projectId === null) return null;
    if (
      projectId === APP_ADVISOR_PROJECT_ID ||
      typeof request !== 'object' ||
      request === null
    )
      return args;
    return [{ ...request, projectId }, ...args.slice(1)];
  }

  private async dispatchHostedChat(
    channel: string,
    request: unknown,
  ): Promise<unknown> {
    const dispatch = this.options.hostedChat;
    // Never through the bridge: that would send it unattributed.
    if (!dispatch) throw new RemoteChannelUnavailableError(channel);
    return dispatch(request);
  }

  /**
   * Session methods outside the IPC allowlists (host file reads, account
   * proxy sign-in, tunnel streams) stay with full desktop controllers, not
   * one-window sessions; uploads see {@link assertUploadProfile}.
   */
  private assertDesktopProfile(method: string): void {
    if (this.options.kind !== 'desktop' || this.oneWindow) {
      throw new RemoteControllerRefusedError(
        `"${method}" is not available to this controller.`,
      );
    }
  }

  /**
   * Uploads also serve interactive browser controllers (CAN-5985): a file the
   * person attaches in the browser is stored here before the send that names
   * it, the effect of Portal's attachment upload. The store is per controller
   * device and expires its files; nothing the browser sends selects a path.
   * Mobile and hosted controllers stay refused, and so do one-window
   * sessions until composer attachments join their list.
   */
  private assertUploadProfile(method: string): void {
    if (
      this.oneWindow ||
      (this.options.kind !== 'desktop' && this.options.kind !== 'browser')
    ) {
      throw new RemoteControllerRefusedError(
        `"${method}" is not available to this controller.`,
      );
    }
  }

  private mismatchError(): RemoteProtocolMismatchError {
    return new RemoteProtocolMismatchError(
      describeLegacyControllerRefusal(
        this.options.hello().name,
        this.options.version,
      ),
    );
  }

  /**
   * Whether hello advertises web preview: a desktop controller that asked
   * for it, a dialer to serve it, and preview allowed now.
   */
  private offersWebPreview(params: HelloParams): boolean {
    return (
      this.options.kind === 'desktop' &&
      !this.oneWindow &&
      this.options.tunnelOpen !== undefined &&
      this.options.webPreview?.allowed() === true &&
      (params.webPreview?.version ?? 0) >= REMOTE_TUNNEL_VERSION
    );
  }

  /**
   * Serves one `tunnel.open`. Decided per open, not when the stream mux is
   * made, so an open refused before a hello negotiated preview does not
   * leave the session refusing every later one. With `webPreview` given, only a
   * session whose hello negotiated preview is dialed; without it,
   * `tunnelOpen` alone decides. The dialer still checks authorization and
   * that preview is allowed on every open.
   */
  private async openTunnelStream(
    request: TunnelOpenRequest,
    signal: AbortSignal,
  ): Promise<TunnelOpenDecision> {
    const open = this.options.tunnelOpen;
    if (
      open === undefined ||
      (this.options.webPreview !== undefined && !this.webPreviewNegotiated)
    )
      return { ok: false, code: 'unavailable' };
    const decision = await open(request, signal);
    if (decision.ok) this.carriedPreview = true;
    return decision;
  }

  /** The session's tunnel streams, made when the first one opens. */
  private tunnelMux(): TunnelStreamMux {
    const session = this.options.session;
    this.tunnels ??= new TunnelStreamMux({
      role: 'host',
      transport: {
        notify: (name, payload, options): boolean =>
          this.rpc.notify(name, payload, options),
        request: (method, params, options): Promise<unknown> =>
          this.rpc.request(method, params, options),
        heldBytes: (): number => session.heldBytes,
        onHeldBytesReleased: (listener): (() => void) =>
          session.onHeldBytesReleased(listener),
      },
      open: (request, signal): Promise<TunnelOpenDecision> =>
        this.openTunnelStream(request, signal),
      ...(this.options.tunnelMaxStreams === undefined
        ? {}
        : { maxStreams: this.options.tunnelMaxStreams }),
    });
    // An open answered after the session closed dials nothing.
    if (this.closed) this.tunnels.close();
    return this.tunnels;
  }

  private handleEvent(name: string, payload: unknown): void {
    if (!this.compatible) return;
    if (!this.ensureAuthorized()) return;
    if (
      this.options.hostedProfile?.firstPartyClient !== undefined &&
      name !== REMOTE_EVENTS.ipcSend
    )
      return;
    if (this.tunnels?.handleEvent(name, payload)) return;
    if (name === REMOTE_EVENTS.appAdvisorWindowState) {
      // A one-window session has no App Advisor window to report.
      if (this.oneWindow) return;
      const state = AppAdvisorWindowStateParamsSchema.safeParse(payload);
      if (state.success) this.options.onAppAdvisorWindowState?.(state.data);
      return;
    }
    if (name !== REMOTE_EVENTS.ipcSend) return;
    const parsed = InvokeParamsSchema.safeParse(payload);
    if (!parsed.success) return;
    const { channel, args, surface } = parsed.data;
    if (!this.allowsSurface(surface)) return;
    if (!this.oneWindowAllowsSend(channel, args)) return;
    if (!this.allowsInvoke(channel, args)) return;
    if (controllerInvokeRefusal(channel, args) !== undefined) return;
    if (this.refusesPersistentEffort(channel, args[0])) return;
    if (this.servesHostedChat(channel)) {
      this.dispatchHostedChat(channel, args[0]).catch(() => undefined);
      return;
    }
    // Reads have no effect as sends; an Orchestrator one never reaches the
    // bridge, nor does a workflow webhook or Bot trigger call, which are
    // invoke-only.
    if (
      this.servesTurnStatus(channel) ||
      channel === IPC_CHANNELS.appAdvisorSlackRelevance ||
      this.servesWorkflowWebhook(channel) ||
      this.servesBotTriggers(channel) ||
      this.namesOrchestrator(channel, args)
    )
      return;
    void this.bridgeFor(surface ?? 'main').then(
      (bridge) => bridge.post(channel, args),
      () => undefined,
    );
  }

  private handleClosed(reason: SessionCloseReason): void {
    if (this.closed) return;
    this.closed = true;
    this.urlWritebacks.clear();
    this.pushSummary.close();
    for (const close of Array.from(this.coreSubscriptions.values())) close();
    this.coreSubscriptions.clear();
    this.coreCalls.abort();
    if (this.attachedCore)
      this.options.core?.release?.(this.controllerDeviceId);
    this.tunnels?.close();
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers.length = 0;
    for (const webContentsId of Array.from(this.leasedWebContents.values()))
      endRemoteInterfaceLease(webContentsId);
    this.leasedWebContents.clear();
    for (const bridge of Array.from(this.bridges.values())) {
      void bridge.then(
        (created) => created.destroy(),
        () => undefined,
      );
    }
    for (const listener of Array.from(this.closedListeners)) listener();
    this.closedListeners.clear();
    this.options.onClose(reason);
  }
}

/**
 * A browser's rejected harness setup call, with host paths out of its
 * message (CAN-6718 review S3). A bridge passes a handler's message as
 * public text, and a raw error can quote this computer's folders. The error
 * keeps its class and fields.
 */
function browserInvokeRejection(channel: string, error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const message = browserHarnessErrorMessage(channel, error.message);
  if (message !== error.message) error.message = message;
  return error;
}

/** This computer's own reads behind a controller's Bot memory decisions. */
function hostBotMemoryReads(bridge: HostBridge): ControllerBotMemoryReads {
  return {
    transcriptPage: (request) =>
      bridge.invoke(IPC_CHANNELS.chatGetTranscriptPage, [request]),
    auditTranscriptOrigin: (request) =>
      getObservabilityService().auditTranscriptBotMemoryOrigin(request),
    searchResults: async (results, query) => {
      // Loaded on first use: the search index is not part of every session.
      const { getChatSearchService } =
        await import('../../chat-search/service');
      return getChatSearchService().withoutBotMemoryMatches(results, query);
    },
  };
}
