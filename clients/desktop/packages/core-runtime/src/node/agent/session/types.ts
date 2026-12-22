import type { ChildToolLiveness } from '@canopy/agent-transcript';
import type { AssistantMode } from '@canopy/agent-transcript/chat-state/assistant-mode';
import type { UsageLimitedChatTarget } from '@canopy/agent-transcript/chat-state/execution-types';
import type { ModelHarness } from '@canopy/agent-transcript/chat-state/model-harnesses';
import type { PipelinePackageCapabilityOverlay } from '@canopy/agent-transcript/chat-state/pipeline';
import type {
  AiCreditsRoutingState,
  ChatQueueTarget,
  ChatSendAutomationDispatch,
  ChatSendMessageRequest,
  ClaudeForkToolResult,
} from '@canopy/agent-transcript/chat-state/types';
import type { AgentSessionHostExtensionRegistry } from './index';

type HostSessionOption<K extends string> =
  K extends keyof AgentSessionHostExtensionRegistry
    ? AgentSessionHostExtensionRegistry[K]
    : unknown;
import type {
  AgentModelConfig,
  CodexContextWindowSetting,
} from '@canopy/protocol/agent-model-config';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type { CodexSpeed } from '@canopy/protocol/automations';
import type {
  BackgroundSet,
  ChatTurnLifecycleEvent,
  InterfaceToolName,
  ProducerBase,
  SessionState,
  SpawnedBy,
  TurnEnded,
  TurnStarted,
} from '@canopy/protocol/canopy-core';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type { ManagedDelegationSurface } from '@canopy/protocol/delegation';
import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type {
  ChatInputAdmission,
  ChatInputWithdrawal,
  ChatSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';

export interface AgentChatTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  /**
   * An automation's turn (CAN-6232). A session passes its own options as its
   * plugin overlay target, so the project defaults it inherits leave out the
   * accounts an "All projects" fill put there (CAN-10104).
   */
  accountResolution?: 'unattended';
}

export interface AgentSessionWorkflowAttachmentRef {
  readonly blobId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface AgentSessionSettingApplication {
  model: 'live' | 'next_turn';
  thinkingLevel: 'live' | 'next_turn';
}

export interface AgentSessionTurnSettings {
  model?: ChatModel;
  thinkingLevel?: ThinkingLevel;
}

export interface AgentSessionPromptSuggestionEventData {
  type: 'canopy_prompt_suggestion';
  text: string;
  turnUserMessageId: string;
}

export interface AgentSessionIngestionLag {
  lagMs: number;
  catchingUp: boolean;
}

export interface AgentSessionIngestionLagEventData {
  type: 'canopy_ingestion_lag';
  lag: AgentSessionIngestionLag | null;
}

/**
 * Structural minimum of `AgentInterfacePort` that session-core modules read
 * directly; providers receive the full host interface port opaquely.
 */
export interface AgentSessionInterfacePort {
  publishPromptSuggestion(
    target: AgentChatTarget,
    data: AgentSessionPromptSuggestionEventData,
  ): void;
  publishIngestionLag(
    target: AgentChatTarget,
    data: AgentSessionIngestionLagEventData,
  ): void;
}

type HostInterfacePort<K extends string> =
  K extends keyof AgentSessionHostExtensionRegistry
    ? AgentSessionHostExtensionRegistry[K] & AgentSessionInterfacePort
    : AgentSessionInterfacePort;

/**
 * Full interface port type when augmented by a host process (e.g. Electron
 * main's `AgentInterfacePort`), defaulting to `AgentSessionInterfacePort` in
 * core packages.
 */
export type AgentSessionHostInterfacePort = HostInterfacePort<'interfacePort'>;

export interface AgentSessionOptions<
  TAppAdvisorRuntime = HostSessionOption<'appAdvisorRuntime'>,
  TPipelineEditorRuntime = HostSessionOption<'pipelineEditorRuntime'>,
  TInheritedCapabilityOverlay = HostSessionOption<'inheritedCapabilityOverlay'>,
  TPackageOverlay = PipelinePackageCapabilityOverlay,
> {
  cwd: string;
  /** Host composition identifies the eligible parent surface. */
  managedDelegationSurface?: ManagedDelegationSurface;
  managedDelegationMode?: ManagedDelegationMode;
  managedDelegationMaxConcurrent?: number;
  managedDelegationMaxDepth?: number;
  managedDelegationLifetimeLimit?: number;
  selectedRepoId?: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  /**
   * Trusted background-run binding (`personal` / `org:<uuid>`). Interactive
   * sessions omit it and capture the live navigation context at creation.
   */
  executionContext?: string;
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  sessionApprovalRules?: ApprovalRule[];
  codexProposalMode?: 'optional' | 'required';
  thinkingLevel?: ThinkingLevel;
  model?: ChatModel;
  selectedModel?: ChatModel;
  sdkSessionId?: string;
  /**
   * Keep no native provider history on disk (workflow assistant chats). The
   * harness ignores `sdkSessionId`, never resumes by id, and prefixes the first
   * message of each new native conversation with `recoverHistory`, the chat's
   * earlier turns rebuilt from the Canopy transcript.
   */
  nativeHistory?: {
    readonly persist: false;
    readonly recoverHistory: (
      userMessageId: string | undefined,
    ) => Promise<string>;
    /**
     * Forget the stored id of the previous native conversation before a new
     * one starts, so its events are not read against a root that is gone.
     */
    readonly forgetNativeConversation: () => Promise<void>;
  };
  codexReconstructionSeedId?: string;
  /** Fork the resumed Claude session instead of continuing it in place. */
  claudeForkSession?: boolean;
  /**
   * Chain uuid the forked resume must stop at (SDK `resumeSessionAt`). Only
   * applied together with `sdkSessionId` + `claudeForkSession`.
   */
  claudeForkResumeAt?: string;
  /** Start fresh and tag the init event so fork provenance discloses it. */
  claudeForkStartsFresh?: boolean;
  /**
   * Answers for tool calls left open at `claudeForkResumeAt`, sent as
   * `tool_result` blocks ahead of the fork's first prompt text.
   */
  claudeForkToolResults?: ClaudeForkToolResult[];
  pluginSelections?: ChatTabPluginSelections;
  packageOverlay?: TPackageOverlay;
  /**
   * `unattended` for a turn an automation sent (CAN-6232): a connector with
   * several accounts loads only the exact or the only account, never the
   * person's default. Omitted for a chat a person runs. Part of the session's
   * capability signature, so the two never share a live session.
   */
  accountResolution?: 'unattended';
  /**
   * An unattended turn's allowed writes on its project's shared connections
   * (CAN-6252), tool names by connection id; absent allows none. Part of the
   * session's capability signature.
   */
  sharedConnectionWrites?: Readonly<Record<string, readonly string[]>>;
  /**
   * CAN-8019: the automation whose standing republish grant this turn holds
   * (its own send only). Host state, read by the `shared_artifact.republish`
   * port; part of the session's capability signature.
   */
  artifactRepublishAutomationId?: string;
  /** Host-private snapshot of this turn's successfully materialized home content. */
  inheritedCapabilityOverlay?: TInheritedCapabilityOverlay;
  /**
   * Opts this session into the global default-plugin overlay: plugin
   * resolution unions `PreferencesData.globalPluginSelections` (minus
   * workspace/chat tombstones read from persisted state) into the session's
   * selections. Set by worktree/cowork chat surfaces; helper surfaces
   * (App Advisor, pipeline editor, one-shot helpers) leave it unset so their
   * explicit selections stay authoritative.
   */
  applyGlobalPluginDefaults?: boolean;
  deferredToolsAllowed?: boolean;
  systemPromptAppend?: string;
  /**
   * Opaque Global Instructions plus opted-in repository instructions, captured
   * only for a new provider session. Excluded from logical-session matching so
   * preference and repository edits do not replace a running conversation.
   */
  globalInstructionsBlock?: string;
  /**
   * Opaque inline instruction text and rule index captured at session creation.
   * Resumes reuse this value; files read through index entries or @file
   * references remain live rather than becoming historical file snapshots.
   */
  globalInstructionsSnapshot?: string;
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
  codexAppServerIdleTimeoutMinutes?: number;
  codexMultiAgentEnabled?: boolean;
  codexMaxConcurrentSubagents?: number | null;
  modelConfig?: AgentModelConfig;
  /** @deprecated Use modelConfig.speed. Legacy alias read after modelConfig. */
  codexFastModeEnabled?: boolean;
  rtkEnabled?: boolean;
  assistantMode?: AssistantMode;
  toolProfileHash?: string;
  /** Code Graph tool advertisement captured for this logical chat session. */
  codeGraphToolsAdvertised?: boolean;
  /**
   * Interface tools bound when the session was created (CAN-4131). Set by the
   * session manager, never by callers; absent means none.
   */
  interfaceTools?: readonly InterfaceToolName[];
  appAdvisorRuntime?: TAppAdvisorRuntime;
  /**
   * BOTS-25 phase 02c: a Bot chat session that started while the `bots`
   * experiment was on gets SaveMemory, SearchMemory and ReadMemory. Set by
   * the App Advisor chat service from its start-time record, never by other
   * callers; absent means none.
   */
  appAdvisorMemoryTools?: boolean;
  /**
   * CAN-10156: a Bot chat session that has the memory tools and started with
   * the Bot modes switch on gets RecordDecision. Set by the App Advisor chat
   * service only; absent means none.
   */
  appAdvisorDecisionTool?: boolean;
  /**
   * A Bot chat session that has the memory tools and started with the Bot
   * work switch on, outside a restricted Slack turn, gets TrackWork, ListWork
   * and Suggest. Set by the App Advisor chat service only; absent means none.
   */
  appAdvisorWorkTools?: boolean;
  pipelineEditorRuntime?: TPipelineEditorRuntime;
  /**
   * Per-session AI Credits fallback routing decision (CAN-838). When
   * `active`, the provider session injects gateway proxy env at spawn and
   * routes through the caller's AI Credits instead of native provider auth.
   */
  aiCreditsRouting?: AiCreditsRoutingState;
  /**
   * Per-chat billing-framework override forcing the user's native
   * Claude/Codex subscription for this session, even when a global AI Credits
   * routing mode (`on` / `on-quota`) is active.
   */
  subscriptionBillingOverride?: boolean;
  /**
   * Whether the account proxy takes this session (CAN-4020), decided once by
   * the session manager when it creates the session so the registry and the
   * session agree on how it is billed.
   */
  accountProxyRouting?: 'proxy' | 'off';
  /** Trusted quota continuation: refuse any other billing connection. */
  requiredAccountProxyConnectionId?: string;
}

export interface AgentSessionSendOptions {
  /** Effort admitted for this Codex send, independent of subsequent live settings changes. */
  codexThinkingLevel?: ThinkingLevel;
  /** The dispatcher identified this particular send as direct interactive input. */
  userInitiatedTurn?: boolean;
  /** Explicit selection plus the canonical host-owned attachment directory. */
  attachments?: { baseDir: string; paths: readonly string[] };
  /** Explicit user-authored sends only; continuations/automation default to false. */
  countsTowardSkillUsage?: boolean;
  userMessageId?: string;
  /** Host execution identity, independent of a reused visible prompt anchor. */
  lifecycleExecutionId?: string;
  /** Antigravity acknowledges a seeded prompt after the native turn completes. */
  onPromptCompleted?: () => Promise<void>;
  /**
   * Sealed workflow assistant attachments the turn delivers (phase 01e4).
   */
  inMemoryAttachments?: readonly AgentSessionWorkflowAttachmentRef[];
}

export type ChatInputSubmitResult =
  | ChatInputAdmission
  | {
      kind: 'pending';
      attemptId: string;
      /** Resolves once with the provider's final answer to a soft-timed-out submit. */
      settlement?: Promise<ChatInputAdmission>;
    };

export interface SteeringTarget {
  sessionId: string;
  turnId?: string;
}

export interface TypedSteeringHandoff {
  expectedTurnId: string;
  /** Synchronous check of the queue head and the captured settings revision. */
  canHandoff(): boolean;
}

/** What a running turn applied, for typed steer admission (CAN-10286). */
export interface TypedSteerAppliedSettings {
  readonly provider: ChatSteeringCapabilities['provider'];
  readonly thinkingLevel: ThinkingLevel;
  readonly aiCreditsRouted: boolean;
  /** Codex only: the service tier the turn started with. */
  readonly serviceTier?: string;
  /** Codex only: the live thread's context window selection. */
  readonly contextWindow?: CodexContextWindowSetting;
}

export interface AgentSession {
  sendMessage(text: string, options?: AgentSessionSendOptions): void;
  getSteeringCapabilities?(): ChatSteeringCapabilities;
  /** Window selection on the live Codex thread, when a steerable turn is known. */
  getAppliedCodexContextWindow?(): CodexContextWindowSetting | undefined;
  getAppliedCodexThinkingLevel?(turnId: string): ThinkingLevel | undefined;
  /** Whether Codex started the running `turnId` through AI Credits. */
  getAppliedCodexAiCreditsRouted?(turnId: string): boolean | undefined;
  /** The service tier Codex started the running `turnId` with. */
  getAppliedCodexServiceTier?(turnId: string): string | undefined;
  getSteeringWorkingDirectory?(): string;
  /**
   * The settings the running user turn `turnId` applied, as a typed steer
   * compares them; undefined for any other turn or when unknown (CAN-10286).
   */
  getTypedSteerAppliedSettings?(
    turnId: string,
  ): TypedSteerAppliedSettings | undefined;
  /**
   * Where a steer submitted now would land: the provider session (Claude SDK
   * session id, Codex thread id) and, for Codex, the active root turn.
   */
  getSteeringTarget?(): SteeringTarget | undefined;
  /** With `target`, a provider whose live turn no longer matches refuses locally. */
  submitSteeringInput?(
    text: string,
    attemptId: string,
    userMessageId: string,
    target?: SteeringTarget,
    handoff?: TypedSteeringHandoff,
  ): Promise<ChatInputSubmitResult>;
  withdrawSteeringInput?(attemptId: string): Promise<ChatInputWithdrawal>;
  /** Settles the old result before returning; preserves the reusable query. */
  interruptWithPendingSweep?(): Promise<void>;
  hasPendingSteeringInput?(): boolean;
  isDisposed?(): boolean;
  getProviderSessionId?(): string | undefined;
  usesMcpServerConfig?(
    serverId: string,
    configId: string,
  ): { displayName: string } | undefined;
  reloadMcpServers?(): Promise<void>;
  setManagedDelegationMode?(mode: ManagedDelegationMode | undefined): void;
  steerActiveTurn?(
    text: string,
    clientUserMessageId?: string,
  ): Promise<boolean>;
  cancel(): Promise<void>;
  destroy(): Promise<void>;
  setPlanMode(enabled: boolean): Promise<void>;
  setApprovalMode(mode: ApprovalMode): Promise<void>;
  getAppliedApprovalMode?(): ApprovalMode | undefined;
  getAppliedApprovalRules?(): readonly ApprovalRule[] | undefined;
  setSpeed?(speed: CodexSpeed): Promise<void>;
  /** @deprecated Use setSpeed. Regular/Fast-only compatibility adapter. */
  setFastMode?(enabled: boolean): Promise<void>;
  /** @deprecated Use setSpeed. */
  setCodexFastMode?(enabled: boolean): Promise<void>;
  setContextWindow?(
    setting: CodexContextWindowSetting | undefined,
  ): Promise<void>;
  setCodexProposalMode?(mode: 'optional' | 'required'): Promise<void>;
  setCodexAppServerIdleTimeoutMinutes?(minutes: number): Promise<void>;
  setRtkEnabled?(enabled: boolean): Promise<void>;
  readonly settingApplication?: AgentSessionSettingApplication;
  getAppliedTurnSettings?(): AgentSessionTurnSettings | undefined;
  setThinkingLevel(level: ThinkingLevel): Promise<void>;
  setModel(model: ChatModel): Promise<void>;
}

export interface AgentProvider<
  TOptions extends AgentSessionOptions = AgentSessionOptions,
  TInterfacePort extends AgentSessionInterfacePort =
    AgentSessionHostInterfacePort,
> {
  createSession(
    opts: TOptions,
    onEvent: (data: unknown) => void | Promise<void>,
    interfacePort: TInterfacePort,
  ): AgentSession;
}

export interface ActivityLiveBgTask {
  taskId: string;
  toolUseId?: string;
  description?: string;
  taskType?: string;
  workflowName?: string;
  spawnDepth?: number;
  isBackgrounded?: boolean;
  status?: 'pending' | 'running' | 'paused';
  phase?: string;
  summary?: string;
  usage?: {
    totalTokens?: number;
    toolUses?: number;
    durationMs?: number;
  };
  stoppable?: false;
  runId?: string;
}

export interface ActivityLiveBgTasksChatState {
  sessionActive: boolean;
  liveTasks: ActivityLiveBgTask[];
}

export interface ChatContextUsageCategory {
  name: string;
  tokens: number;
  kind: 'used' | 'free' | 'buffer' | 'deferred';
}

export interface ChatContextUsageBreakdown {
  categories: ChatContextUsageCategory[];
  totalTokens: number;
  maxTokens: number;
  percentage: number;
}

export interface ChatActiveSessionInfo {
  chatId: string;
  projectId: string;
  worktreeId: string;
  providerType: AgentProviderType;
  executionHarness?: ModelHarness;
  model?: ChatModel;
  turnActive: boolean;
  createdAt: number;
  lastActivityAt: number;
  turnStartedAt?: number;
  turnElapsedMs?: number;
  turnCount: number;
  pendingMessageCount: number;
  activeBackgroundTaskCount?: number;
  lastEventType?: string;
  settingApplication?: AgentSessionSettingApplication;
  appliedTurnSettings?: AgentSessionTurnSettings;
  turnSettings?: SessionTurnSettings;
}

export interface UsageLimitedChatEntry extends UsageLimitedChatTarget {
  usageResumeAccountEmail?: string;
  interruptedUserMessageId?: string;
  accountProxyConnectionId?: string;
  accountProxyAutoResumeSuppressed?: boolean;
  provider: AgentProviderType;
  detectedAt: number;
  resetsAt?: number;
  resumeReason?:
    | 'usage_limit'
    | 'provider_sign_in'
    | 'app_shutdown'
    | 'authentication';
  authenticationAttemptId?: string;
  workspaceName: string;
  chatTitle: string;
  workspaceType?: WorkspaceType;
}

export interface ResolvedAgentModelConfig {
  thinkingLevel: ThinkingLevel;
  speed: CodexSpeed;
  fastMode: boolean;
  contextWindow?: CodexContextWindowSetting;
}

export interface CodexLiveBackgroundTaskInput {
  taskId: string;
  taskType: 'local_agent' | 'local_bash';
  description?: string;
  toolUseId?: string;
}

export interface CodexBackgroundOwnerToken {
  readonly scope: AgentChatTarget;
}

export interface ClaudeNativeSubagentTask {
  taskId: string;
  backgrounded: boolean;
}

export interface LiveBackgroundTaskOwner {
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  liveTasks: ActivityLiveBgTask[];
}

export type SessionStopCause =
  | 'stop'
  | 'recycle'
  | 'archive'
  | 'crash'
  | 'external_signal'
  | 'session_ended';

export type SessionRecreateReason =
  | 'stop'
  | 'approval'
  | 'plan'
  | 'plugins'
  | 'managed_delegation'
  | 'codex_preferences'
  | 'claude_mods'
  | 'account'
  | 'organization'
  | 'bot_instructions'
  | 'unspecified';

export interface SessionSteerSettingsCheck {
  readonly current: boolean;
  readonly recreateOnNextTurn: boolean;
  readonly recreateReasons?: ReadonlySet<SessionRecreateReason>;
  readonly authMatches: boolean;
  readonly pluginsMatch: boolean;
  readonly routingMatches: boolean;
}

export type SessionTurnSettings = Pick<
  ChatSendMessageRequest,
  | 'model'
  | 'modelSelectionMode'
  | 'providerType'
  | 'executionHarness'
  | 'pluginSelections'
  | 'planMode'
  | 'modelConfig'
  | 'thinkingLevel'
  | 'approvalMode'
  | 'sessionApprovalRules'
  | 'codexProposalMode'
  | 'codexFastModeEnabled'
  | 'deferredToolsAllowed'
  | 'selectedRepoId'
>;

export type ChatSessionActivityListener = () => void;
export type LiveBackgroundTasksListener = (sessionKey: string) => void;

export interface ChatTurnConcurrencySnapshot {
  activeTurns: number;
  pendingMessages: number;
}

export type IdleChatSessionReleaseDecision = 'release' | 'wait' | 'retain';

export class SessionUnavailableForTaskStopError extends Error {
  constructor(message = 'No active session is available to stop that task') {
    super(message);
    this.name = 'SessionUnavailableForTaskStopError';
  }
}

export function isSessionUnavailableForTaskStopError(
  error: unknown,
): error is SessionUnavailableForTaskStopError {
  return (
    error instanceof SessionUnavailableForTaskStopError ||
    (error instanceof Error &&
      error.name === 'SessionUnavailableForTaskStopError')
  );
}

export type StopBackgroundTaskOutcome = 'stopped' | 'already-finished';
export type CodexChatScope = 'worktree' | 'standalone' | 'app-advisor' | 'all';
export type CodexNativeSubagentInterruptState =
  | 'not_found'
  | 'not_running'
  | 'running';
export type SessionKeyOwnership = 'registered' | 'released' | 'replaced';

/** Aggregated per root chat; sessionKey is `${projectId}/${worktreeId}/${chatId}`. */
export interface DelegationActivityEntry {
  readonly sessionKey: string;
  /** Slot holders: starting or running. */
  readonly live: number;
  /** Waiting for a slot. */
  readonly queued: number;
}

/** Refusal for closing or archiving a chat whose delegates are still live. */
export const LIVE_DELEGATES_CHAT_REFUSAL =
  'Delegates are still running in this chat. Stop them first.';
/** Refusal for removing a worktree, Work Entry or project with live delegates. */
export const LIVE_DELEGATES_REMOVAL_REFUSAL =
  'Delegates are still running here. Stop them first.';
/** SetAutoArchive result when the archive waits for live delegates. */
export const AUTO_ARCHIVE_DEFERRED_FOR_DELEGATES =
  'Auto-archive is on. This chat will be archived after its delegates finish.';
/** Refusal for closing or archiving a chat whose provider agents or workflows are live. */
export const BACKGROUND_WORK_CHAT_REFUSAL =
  'Background agents or workflows are still running in this chat. Stop them first.';
/** Refusal for removing a worktree, Work Entry or project with live provider agents or workflows. */
export const BACKGROUND_WORK_REMOVAL_REFUSAL =
  'Background agents or workflows are still running here. Stop them first.';
/** SetAutoArchive result when the archive waits for provider agents or workflows. */
export const AUTO_ARCHIVE_DEFERRED_FOR_BACKGROUND_WORK =
  'Auto-archive is on. This chat will be archived after its background agents and workflows finish.';

/**
 * A close, archive or removal refused because delegates are live. `code`
 * lets Portal adapters report it as a conflict rather than a failure.
 */
export class LiveDelegationsError extends Error {
  readonly code = 'conflict';

  constructor(message: string) {
    super(message);
    this.name = 'LiveDelegationsError';
  }
}

/** Why a chat cannot close: its delegates first, then provider agents or workflows. */
export type CloseBlockReason = 'delegates' | 'background';

export interface DelegationLifecycle {
  /**
   * Whether the delegation service itself has loaded, for a host that installs
   * a lifecycle facade at startup; absent, the installed lifecycle is it.
   */
  isInstalled?(): boolean;
  /**
   * Whether teardown of this scope must close delegation state, which a
   * daemon may hold before the in-process service loads; absent, only an
   * installed lifecycle needs it.
   */
  needsScopeClose?(scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): boolean;
  shutdown(): Promise<void>;
  /** Absent: nothing in this lifecycle to revoke. */
  revoke?(
    harnessId?: string,
    options?: { readonly retainOnFailure?: boolean },
  ): Promise<void>;
  /** Absent: nothing in this lifecycle to close. */
  closeScope?(
    target: Omit<ChatQueueTarget, 'chatId'> & { chatId?: string },
  ): Promise<void>;
  isDeliveryActive(target: ChatQueueTarget, deliveryId: string): boolean;
  claimDelivery(target: ChatQueueTarget, deliveryId: string): boolean;
  releaseDelivery(target: ChatQueueTarget, deliveryId: string): void;
  retireDelivery(target: ChatQueueTarget, deliveryId: string): void;
}

export type TurnLifecycleProvider = ProducerBase['provider'];

export interface TurnLifecycleScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

type ProducerStampKey =
  | 'version'
  | 'provider'
  | 'projectId'
  | 'worktreeId'
  | 'chatId'
  | 'sequence'
  | 'eventId'
  | 'observedAtMs';

export type TurnStartedFields = Omit<TurnStarted, ProducerStampKey | 'type'>;
export type TurnEndedFields = Omit<TurnEnded, ProducerStampKey | 'type'>;
export type SessionStateFields = Omit<SessionState, ProducerStampKey | 'type'>;
export type BackgroundSetFields = Omit<
  BackgroundSet,
  ProducerStampKey | 'type'
>;

export interface TurnLifecycleProducer {
  turnStarted(fields: TurnStartedFields): void;
  turnEnded(fields: TurnEndedFields): void;
  sessionState(fields: SessionStateFields): void;
  backgroundSet(fields: BackgroundSetFields): void;
}

export type TurnLifecycleSink =
  | ((event: ChatTurnLifecycleEvent) => void)
  | null;

export type TurnLifecycleEndedLookup =
  | ((scope: TurnLifecycleScope, turnId: string) => boolean)
  | null;

export type TurnLifecycleHostRestartLookup =
  | ((scope: TurnLifecycleScope) => boolean)
  | null;

export interface TurnLifecycleContinuation {
  userMessageId: string;
  spawnedBy: SpawnedBy;
}

export interface OwnedTurnState {
  markTurnActive(userMessageId?: string): void;
  markTurnIdle(): void;
  markTurnAwaitingUser(): void;
  recordSessionEvent(data: unknown): void;
  noteSessionMessageQueued(pendingMessageCount: number): void;
  ownsKeyResources(): boolean;
}

export interface ChatQueueRevivalLease {
  readonly rootId: string;
  readonly epoch: number;
}

export interface ChatTurnRootAcceptance {
  accepted: boolean;
  lease?: ChatQueueRevivalLease;
}

export type ChatTurnRootAcceptanceResult = boolean | ChatTurnRootAcceptance;

export interface PendingTurnRouteLifecycle {
  dispatchOwner: symbol;
  operationEpoch: number;
  turnUserMessageId: string;
  acceptTurnRoot?: (
    turnUserMessageId: string,
  ) => ChatTurnRootAcceptanceResult | Promise<ChatTurnRootAcceptanceResult>;
  drainEventsBeforeRemoval: () => Promise<void>;
  onRemoved?: () => void;
}

export type TurnRouteLifecycle = Omit<
  PendingTurnRouteLifecycle,
  'dispatchOwner' | 'operationEpoch'
> &
  Partial<
    Pick<PendingTurnRouteLifecycle, 'dispatchOwner' | 'operationEpoch'>
  > & {
    /**
     * The session policy revision at which the send chose to keep a session
     * an organization change retired, for its background work (CAN-9961).
     */
    keepsRetiredSessionAtRevision?: number;
  };

export interface RoutedSessionPressureSnapshot {
  routeCount: number;
  activeCount: number;
  waitingCount: number;
  estimatedChargedBytes: number;
  oldestAgeMs: number;
  activeUncertainCount: number;
  waitingUncertainCount: number;
}

export interface HelperUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningOutputTokens?: number;
  totalCostUsd?: number;
  messageCount?: number;
  assistantMessageCount?: number;
}

export interface SummaryResult {
  text: string;
  usage: HelperUsage;
  fallback?: { reason: string; retryable?: boolean; skipped?: true };
}

export interface AutomationTurnFacts {
  readonly automationDispatch?: ChatSendAutomationDispatch;
  readonly automationName?: string;
}

export interface ChildToolsSettlementHandle {
  stop(): void;
  drain(): Promise<void>;
}

export interface ProviderContractDiagnosticRecord {
  version: 1;
  timestamp: string;
  kind:
    | 'provider_contract_unknown_event'
    | 'provider_contract_gate_missing'
    | 'provider_harness_version';
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  providerType: 'claude' | 'codex';
  providerContractEvent?: string;
  providerHarnessVersion?: string;
}

export interface ClaudeContractGuard {
  observe(data: unknown, rootResult?: boolean): void;
  processRestarted(): void;
}

export interface CodexContractGuard {
  observe(method: string, userAgent: string | undefined): void;
}

export interface AgentSessionBackgroundWorkTarget {
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  hasBackgroundWork: boolean;
  blocksClose: boolean;
  backgroundTasks: number;
}

export interface AgentSessionLiveness {
  foreground: boolean;
  background: boolean;
}

export type { ChatSendMessageRequest, ChildToolLiveness };
