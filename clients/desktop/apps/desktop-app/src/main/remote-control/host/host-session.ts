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
import { CommandOutputEncoder } from '../command-output';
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
  projectControllerBotList,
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
  secretSafeWorkflowRun,
  type PairedReadChat,
} from './agent-transcript-secrets';
import { readPairedChatCopies } from './paired-chat-copies';
import { isChatStateConstructionAdmitted } from '../../services/chat-state-construction-gate';
import { pairedAuditEvent, pairedPushPayload } from './paired-chat-access';
import { cutProviderEventFor } from './paired-chat-fields';
import { withStoredMessageIds } from './paired-message-ids';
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
  RpcKeptError,
  RpcKeptReply,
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
import { webPreviewControllerKind } from '@canopy/core-runtime/node/loopback-tunnel';
import {
  TunnelStreamMux,
  type TunnelOpenDecision,
  type TunnelOpenHandler,
  type TunnelOpenRequest,
} from '@canopy/core-runtime/node/loopback-tunnel';

export interface HostSessionOptions {
  session: SecureSession;
  createBridge: (
    surface: RemoteSurface,
    exactWorktreeBaseBranch: boolean,
  ) => Promise<HostBridge>;
  mainWindowPushes: MainWindowPushSource;
  uploads: RemoteUploadStore;
  readFile: HostFileReader;
  serveHtmlFile?: (
    controllerDeviceId: string,
    params: PreviewHtmlFileParams,
  ) => Promise<PreviewHtmlFileResult>;
  disposition: (channel: string) => RemoteChannelDisposition;
  kind: DeviceKind;
  attributedDeviceId: string;
  revokeOwnPairing?: () => Promise<void>;
  isAuthorized: () => boolean;
  hostedChat?: (request: unknown) => Promise<unknown>;
  hostedProfile?: HostedInvocationProfile;
  hostedOrchestrator?: {
    readsChat(entryId: string, chatId: string): Promise<boolean>;
    readProject?(entryId: string, chatId: string): Promise<string | null>;
    turnStatus(request: unknown): Promise<unknown>;
    relevance?(request: unknown): Promise<unknown>;
  };
  hostedWorkflowWebhooks?: (
    channel: string,
    request: unknown,
  ) => Promise<unknown>;
  hostedBotTriggers?: (request: unknown) => Promise<unknown>;
  version: RemoteVersion;
  hello: () => Pick<HelloResult, 'name' | 'platform'>;
  servesDecisions?: () => boolean;
  orchestratorName?: () => string | undefined;
  chatBotIdentity?: ControllerBotIdentityRead;
  botImageUrl?: ControllerBotImageUrlRead;
  refreshBotRegistry?: ControllerBotRegistryRefresh;
  botImageChanges?: (listener: () => void) => () => void;
  orchestratorPrimaryChatId?: () => Promise<string | null>;
  customBots?: ControllerCustomBotsRead;
  onClose: (reason: SessionCloseReason) => void;
  relayQueuedBytes?: () => number | undefined;
  onBridgeError?: (error: unknown) => void;
  onAppAdvisorWindowState?: (state: AppAdvisorWindowStateParams) => void;
  completeAccountProxySignIn?: (
    controllerDeviceId: string,
    callback: AccountProxySignInCallbackParams,
  ) => Promise<void>;
  completeMcpSignIn?: (
    from: { controllerDeviceId: string; session: object },
    callback: McpSignInCallbackParams,
  ) => Promise<McpSignInCallbackResult>;
  core?: RemoteCoreAccess;
  clock?: HostClocks;
  secretRequests?: RemoteSecretRequestPort;
  storedStartPages?: StoredStartPages;
  tunnelOpen?: TunnelOpenHandler;
  tunnelMaxStreams?: number;
  webPreview?: {
    allowed(): boolean;
  };
}

const WORKFLOW_WEBHOOK_CHANNEL_SET: ReadonlySet<string> = new Set(
  Object.values(WORKFLOW_WEBHOOK_COMPUTER_CHANNELS),
);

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

type SecretRequestController = 'browser' | 'mobile';

function servesSecretRequests(
  kind: DeviceKind,
): kind is SecretRequestController {
  return kind === 'browser' || kind === 'mobile';
}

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
const MCP_SIGN_IN_OPEN_TIMEOUT_MS = 30_000;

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

export class RemoteHostSession {
  readonly rpc: RpcPeer;
  private readonly bridges = new Map<RemoteSurface, Promise<HostBridge>>();
  private readonly startedBridges = new Map<RemoteSurface, HostBridge>();
  private readonly leasedWebContents = new Map<RemoteSurface, number>();
  private forwarder: PushForwarder | null = null;
  private readonly unsubscribers: Array<() => void> = [];
  private readonly chatEventInterestFilter = new ChatEventInterestFilter();
  private readonly signInText = new BrowserSignInTextScrubber();
  private closed = false;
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
      } catch {}
    },
  );
  private readonly pushSummary = new RemotePushSummaryAccumulator(
    () => this.startedBridges.get('main')?.getChatInterest(),
    (summary) => {
      try {
        const { session } = this.options;
        const relayQueuedBytes = this.options.relayQueuedBytes?.();
        const memory = process.memoryUsage();
        const remotePushSummary: RemotePushSummary = {
          ...summary,
          transport: {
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
      } catch {}
    },
    ({ closing, recorded }) => {
      if (closing) this.requestSummary.close({ keepLastWindow: recorded });
      else this.requestSummary.flushWindow();
    },
  );
  private compatible = false;
  private oneWindow = false;
  private exactWorktreeBaseBranch = false;
  private queuedHookStatus = false;
  private secretSettleReason = false;
  private codexPersistentEffort = false;
  private issueSnapshotKinds = false;
  private commandOutput: CommandOutputEncoder | undefined;
  private sendRefusal = false;
  private greeted = false;
  private expiries = false;
  private coreCallOperations: ReadonlySet<string> = new Set();
  private readonly clock: SessionClock;
  private readonly coreSubscriptions = new Map<string, () => void>();
  private readonly closedListeners = new Set<() => void>();
  private readonly pullRequestRefreshed = new Set<string>();
  private readonly coreCalls = new AbortController();
  private attachedCore = false;
  private readonly urlWritebacks: ControllerUrlWritebacks;
  private tunnels: TunnelStreamMux | null = null;
  private webPreviewNegotiated = false;
  private carriedPreview = false;
  private carriedAttachmentPreview = false;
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
      if (
        (options.kind === 'mobile' || options.kind === 'browser') &&
        options.botImageChanges
      )
        this.unsubscribers.push(
          options.botImageChanges(() => this.cueBotIdentities()),
        );
    }
  }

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

  get attributedDeviceId(): string {
    return this.options.attributedDeviceId;
  }

  get kind(): DeviceKind {
    return this.options.kind;
  }

  get isOneWindow(): boolean {
    return this.oneWindow;
  }

  get supportsCodexPersistentEffort(): boolean {
    return this.codexPersistentEffort;
  }

  get readsSendRefusal(): boolean {
    return this.sendRefusal;
  }

  get servesControllerWindows(): boolean {
    return this.compatible && !this.oneWindow;
  }

  private assertControllerWindows(): void {
    if (this.oneWindow) {
      throw new RemoteControllerRefusedError(
        'A one-window session has no window for this request.',
      );
    }
  }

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

  private oneWindowAllows(channel: string): boolean {
    return (
      !this.oneWindow ||
      oneWindowMayUseChannel(channel, this.options.disposition)
    );
  }

  private oneWindowAllowsInvoke(
    channel: string,
    args: readonly unknown[],
  ): boolean {
    return (
      !this.oneWindow ||
      oneWindowMayInvoke(channel, args, this.options.disposition)
    );
  }

  private oneWindowAllowsSend(
    channel: string,
    args: readonly unknown[],
  ): boolean {
    return (
      !this.oneWindow ||
      oneWindowMaySend(channel, args, this.options.disposition)
    );
  }

  private allowsSurface(surface: RemoteSurface | undefined): boolean {
    return !this.oneWindow || surface === undefined || surface === 'main';
  }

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

  start(): Promise<HostBridge> {
    return this.bridgeFor('main');
  }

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

  bridgeWindow(surface: RemoteSurface): BrowserWindow | null {
    return this.startedBridges.get(surface)?.window ?? null;
  }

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
        if (
          channel === IPC_CHANNELS.chatHookTabStarted &&
          !this.queuedHookStatus &&
          typeof args[0] === 'object' &&
          args[0] !== null &&
          'queuedHookStatusOnly' in args[0] &&
          args[0].queuedHookStatusOnly === true
        )
          return;
        if (controllerPushWithheld(channel, args)) return;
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
    let projectedArgs = controllerKindPushArgs(
      this.options.kind,
      channel,
      args,
    );
    const shown = pairedPushPayload(projectedArgs[0]);
    if (shown === null) return;
    if (projectedArgs.length > 0)
      projectedArgs = [shown.payload, ...projectedArgs.slice(1)];
    if (channel === IPC_CHANNELS.observabilityEvent) {
      const event = pairedAuditEvent(projectedArgs[0]);
      if (event === null) return;
      projectedArgs = [event];
    }
    if (
      channel === IPC_CHANNELS.chatEvent &&
      !isChatStateConstructionAdmitted()
    ) {
      const event = this.options.isAuthorized()
        ? cutProviderEventFor(this.options.kind, projectedArgs[0])
        : null;
      if (event === null) return;
      projectedArgs = [event];
    }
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
    projectedArgs = projectControllerBotMemoryPush(channel, projectedArgs);
    const hostOnly = projectControllerHostOnly(
      projectedArgs,
      this.options.session.grant,
      { issueSnapshotKinds: this.issueSnapshotKinds },
    );
    if (Array.isArray(hostOnly)) projectedArgs = hostOnly;
    const urlArgs = projectPhoneChatPush(
      channel,
      this.options.kind,
      remoteLiveTaskPush(
        channel,
        projectControllerPush(channel, projectedArgs),
      ),
    );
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
    const output =
      channel === IPC_CHANNELS.chatStateChanged
        ? this.commandOutput
        : undefined;
    const sentArgs = output?.encode(wireArgs, surface) ?? wireArgs;
    const sent = this.rpc.notify(
      REMOTE_EVENTS.push,
      surface === undefined
        ? { channel, args: sentArgs }
        : { channel, args: sentArgs, surface },
      {
        onSerialized: (serializedBytes) => {
          bytes = serializedBytes;
        },
      },
    );
    if (sent)
      this.pushSummary.forwarded(channel, args, bytes, interest ?? null);
    else output?.clear();
  }

  close(reason: SessionCloseReason): void {
    this.withoutPreviewResume();
    if (reason === 'revoked') {
      this.withoutAttachmentPreviewResume();
      this.options.session.discardUnsent({ revoked: true });
    }
    this.rpc.close(reason);
  }

  get carriedPreviewData(): boolean {
    return this.carriedPreview;
  }

  endWithoutResume(): void {
    if (this.closed) return;
    this.options.session.setResumeNegotiated(false);
    this.options.session.discardUnsent();
    this.rpc.close('closed');
  }

  end(reason: RemoteSessionEndReason): void {
    if (this.closed) return;
    this.withoutPreviewResume();
    if (reason === 'revoked') this.withoutAttachmentPreviewResume();
    this.options.session.discardUnsent({ revoked: reason === 'revoked' });
    this.rpc.notify(REMOTE_EVENTS.ended, { reason });
    this.rpc.close('revoked');
  }

  private withoutPreviewResume(): void {
    if (this.carriedPreview) this.options.session.setResumeNegotiated(false);
  }

  stopAttachmentPreviews(): void {
    if (this.closed) return;
    this.attachmentPreviewsStopped = true;
    this.options.session.revokeRevocable();
    this.withoutAttachmentPreviewResume();
  }

  private withoutAttachmentPreviewResume(): void {
    if (this.carriedAttachmentPreview)
      this.options.session.setResumeNegotiated(false);
  }

  async showOpenDialog(params: DialogOpenParams): Promise<DialogOpenResult> {
    this.assertControllerWindows();
    const result = DialogOpenResultSchema.parse(
      await this.rpc.request(REMOTE_METHODS.dialogOpen, params, {
        timeoutMs: null,
      }),
    );
    return result;
  }

  async openAccountProxySignIn(
    params: AccountProxySignInOpenParams,
  ): Promise<void> {
    if (!this.compatible) throw this.mismatchError();
    await this.rpc.request(REMOTE_METHODS.accountProxySignInOpen, params);
  }

  endAccountProxySignIn(state: string): void {
    if (this.closed) return;
    this.rpc.notify(REMOTE_EVENTS.accountProxySignInEnded, { state });
  }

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

  endMcpSignIn(state: string): void {
    if (this.closed) return;
    this.rpc.notify(REMOTE_EVENTS.mcpSignInEnded, { state });
  }

  private get servesMcpSignIn(): boolean {
    return (
      this.options.completeMcpSignIn !== undefined &&
      this.options.kind === 'desktop' &&
      !this.oneWindow
    );
  }

  onClosed(listener: () => void): () => void {
    if (this.closed) {
      listener();
      return () => undefined;
    }
    this.closedListeners.add(listener);
    return () => this.closedListeners.delete(listener);
  }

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
        let args = invoked.args;
        if (!this.allowsSurface(surface))
          throw new RemoteChannelUnavailableError(channel);
        const decision = this.invokeDecision(channel, args);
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
        const bridgeArgs =
          channel !== REMOTE_IPC_CHANNELS.pluginsInstallPlugin
            ? args
            : this.options.kind === 'browser' &&
                installRefreshToken !== undefined
              ? [...args, installRefreshToken]
              : args.slice(0, 3);
        const stored = withStoredMessageIds(channel, bridgeArgs);
        const delivered = stored.hide(
          await this.invokeWithStoredUrls(
            bridge,
            surface ?? 'main',
            channel,
            stored.args,
          ).catch((error: unknown) => {
            const hidden = stored.hideError(error);
            throw this.options.kind === 'browser'
              ? browserInvokeRejection(channel, hidden)
              : hidden;
          }),
        );
        const urlResult = projectControllerResult(
          channel,
          projectControllerHostOnly(
            await projectControllerBotMemoryResult(
              channel,
              args,
              delivered,
              hostBotMemoryReads(bridge),
            ),
            this.options.session.grant,
            { issueSnapshotKinds: this.issueSnapshotKinds },
          ),
        );
        const textless = projectPhoneChatReply(
          channel,
          this.options.kind,
          args,
          await projectControllerBotIdentity(
            channel,
            this.options.kind,
            args,
            await projectControllerBotList(
              channel,
              this.options.kind,
              remoteLiveTaskResult(channel, urlResult),
              this.botIdentityExtras(),
            ),
            this.options.chatBotIdentity,
            this.botIdentityExtras(),
          ),
        );
        const projected =
          this.options.kind === 'browser'
            ? projectBrowserResult(channel, textless)
            : textless;
        const stillServed = (): Promise<boolean> =>
          this.oneWindow
            ? requestNamesLiveChat(args[0])
            : Promise.resolve(true);
        const chat: PairedReadChat = {
          request: args[0],
          copies: () => readPairedChatCopies(args[0]),
        };
        const result =
          channel === IPC_CHANNELS.activityReadChatWorkflowAgentTranscript
            ? await secretSafeAgentTranscript(
                projected,
                stillServed,
                chat,
                this.options.kind === 'desktop' && this.oneWindow,
              )
            : channel === IPC_CHANNELS.activityReadTaskOutput
              ? await secretSafeTaskOutput(
                  projected,
                  stillServed,
                  chat,
                  this.options.kind === 'desktop' && this.oneWindow,
                )
              : channel === IPC_CHANNELS.activityReadChatWorkflowRun
                ? await secretSafeWorkflowRun(projected, stillServed, chat)
                : projected;
        if (
          channel === IPC_CHANNELS.chatReadAttachmentPreview &&
          carriesPictureBytes(result)
        ) {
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
          channel === IPC_CHANNELS.fileReadRange ||
          channel === IPC_CHANNELS.botDecisionsList ||
          channel === IPC_CHANNELS.botDecisionsAnswer ||
          channel === IPC_CHANNELS.botDecisionsReadArtifact
        ) {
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
        try {
          await revoke();
        } catch (error) {
          throw new RpcKeptError(error);
        }
        this.urlWritebacks.clear();
        const result: PairRevokeResult = { revoked: true };
        return new RpcKeptReply(result);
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
        this.assertPreviewProfile(method);
        return this.tunnelMux().serveOpen(params);
      default:
        throw new UnknownRemoteMethodError(method);
    }
  }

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

  private requireCore(method: string): RemoteCoreAccess {
    const core = this.options.core;
    if (!core) throw new UnknownRemoteMethodError(method);
    if (!this.greeted) throw this.mismatchError();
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
    let cancelled = false;
    let ended = false;
    const reservation = (): void => {
      cancelled = true;
    };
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
          if (this.coreSubscriptions.get(subscriptionKey) !== entry) {
            if (isEndFrame(frame)) ended = true;
            return;
          }
          this.rpc.notify(REMOTE_EVENTS.coreEvent, { subscriptionKey, frame });
          if (!isEndFrame(frame)) return;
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
      if (!this.greeted) session.setResumeNegotiated(false);
      throw this.mismatchError();
    }
    const decision = negotiateHello(
      parsed.data,
      this.options.kind,
      this.options.version,
    );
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
    const resume =
      decision.outcome === 'compatible' &&
      session.purpose === 'control' &&
      (parsed.data.transport?.resume ?? 0) >= REMOTE_TRANSPORT_RESUME_VERSION;
    session.setResumeNegotiated(resume);
    if (decision.outcome === 'refused') {
      throw new RemoteControllerRefusedError(decision.reason);
    }
    this.oneWindow = decision.oneWindow;
    if (!this.greeted) {
      this.codexPersistentEffort =
        decision.outcome === 'compatible' &&
        (this.options.kind === 'desktop' || this.options.kind === 'browser') &&
        parsed.data.codexPersistentEffort === true;
      if (
        decision.outcome === 'compatible' &&
        this.options.kind === 'desktop' &&
        hello.features &&
        parsed.data.chatStateOutputAppends === true
      )
        this.commandOutput = new CommandOutputEncoder();
      this.issueSnapshotKinds =
        decision.outcome === 'compatible' &&
        this.options.kind === 'desktop' &&
        parsed.data.issueSnapshotKinds === true;
    }
    this.greeted = true;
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
        capabilities: ONE_WINDOW_CAPABILITIES.filter(
          (capability) =>
            capability !== 'backgroundOutput' ||
            typeof process.getuid === 'function',
        ),
      };
    if (!this.compatible) {
      this.queuedHookStatus =
        this.options.kind === 'desktop' &&
        !this.oneWindow &&
        parsed.data.queuedHookStatus === true;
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
    if (this.commandOutput && hello.features)
      hello.features.chatStateOutputAppends = true;
    if (this.codexPersistentEffort && hello.features)
      hello.features.codexPersistentEffort = true;
    if (
      (this.options.kind === 'desktop' || this.options.kind === 'browser') &&
      !this.oneWindow &&
      hello.features
    ) {
      hello.features.bots = true;
      hello.features.botsArchive = true;
      hello.features.slackInterestTerms = true;
      if (this.options.kind === 'browser') {
        hello.features.suggestedBots = true;
        hello.features.botTriggers = true;
        hello.features.botSchedules = true;
        hello.features.botWork = true;
        hello.features.botMode = true;
        hello.features.botSignIns = true;
      }
    }
    if (this.servesMcpSignIn && hello.features) hello.features.mcpSignIn = true;
    if (this.options.kind === 'desktop' && !this.oneWindow && hello.features)
      hello.features.planImportInstruction = true;
    if (this.options.kind === 'browser' && hello.features)
      hello.features.chatSendSteerIntent = true;
    if (
      (this.options.kind === 'browser' || this.options.kind === 'hosted') &&
      hello.features
    )
      hello.features.chatPluginBase = true;
    if (
      this.options.hostedProfile?.firstPartyClient === 'slack' &&
      hello.features
    )
      hello.features.slackAgentThreads = true;
    if (
      (this.options.kind === 'mobile' || this.options.kind === 'browser') &&
      hello.features &&
      voiceCallServed()
    )
      hello.features.voiceCall = true;
    if (this.options.kind === 'mobile') {
      if (hello.features)
        hello.features.botDecisions = this.options.servesDecisions?.() === true;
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
        lan: false,
      };
    }
    this.start().catch((error: unknown) => this.options.onBridgeError?.(error));
    return resume
      ? { ...hello, transport: { resume: REMOTE_TRANSPORT_RESUME_VERSION } }
      : hello;
  }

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

  private readOrchestratorName(): string | undefined {
    try {
      return this.options.orchestratorName?.();
    } catch {
      return undefined;
    }
  }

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

  private servesTurnStatus(channel: string): boolean {
    return (
      channel === IPC_CHANNELS.appAdvisorSlackTurnStatus ||
      channel === IPC_CHANNELS.appAdvisorMessagingTurnStatus
    );
  }

  private servesWorkflowWebhook(channel: string): boolean {
    return WORKFLOW_WEBHOOK_CHANNEL_SET.has(channel);
  }

  private servesBotTriggers(channel: string): boolean {
    return channel === BOT_TRIGGERS_DELIVER_CHANNEL;
  }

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
    if (!dispatch) throw new RemoteChannelUnavailableError(channel);
    return dispatch(request);
  }

  private assertDesktopProfile(method: string): void {
    if (this.options.kind !== 'desktop' || this.oneWindow) {
      throw new RemoteControllerRefusedError(
        `"${method}" is not available to this controller.`,
      );
    }
  }

  private assertPreviewProfile(method: string): void {
    if (this.oneWindow || !webPreviewControllerKind(this.options.kind)) {
      throw new RemoteControllerRefusedError(
        `"${method}" is not available to this controller.`,
      );
    }
  }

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

  private offersWebPreview(params: HelloParams): boolean {
    return (
      webPreviewControllerKind(this.options.kind) &&
      !this.oneWindow &&
      this.options.tunnelOpen !== undefined &&
      this.options.webPreview?.allowed() === true &&
      (params.webPreview?.version ?? 0) >= REMOTE_TUNNEL_VERSION
    );
  }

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
    if (
      this.servesTurnStatus(channel) ||
      channel === IPC_CHANNELS.appAdvisorSlackRelevance ||
      this.servesWorkflowWebhook(channel) ||
      this.servesBotTriggers(channel) ||
      this.namesOrchestrator(channel, args)
    )
      return;
    void this.bridgeFor(surface ?? 'main').then(
      (bridge) => {
        try {
          bridge.post(channel, [...withStoredMessageIds(channel, args).args]);
        } catch {}
      },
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

function browserInvokeRejection(channel: string, error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const message = browserHarnessErrorMessage(channel, error.message);
  if (message !== error.message) error.message = message;
  return error;
}

function hostBotMemoryReads(bridge: HostBridge): ControllerBotMemoryReads {
  return {
    transcriptPage: (request) =>
      bridge.invoke(IPC_CHANNELS.chatGetTranscriptPage, [request]),
    auditTranscriptOrigin: (request) =>
      getObservabilityService().auditTranscriptBotMemoryOrigin(request),
  };
}
