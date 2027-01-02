import type { ClaudeSessionSettings } from '../agent-settings/claude-session-settings';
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

export interface AgentSessionInterfacePort {
  publishPromptSuggestion(
    target: AgentChatTarget,
    data: AgentSessionPromptSuggestionEventData,
    isCurrent?: () => boolean,
  ): void | Promise<void>;
  publishIngestionLag(
    target: AgentChatTarget,
    data: AgentSessionIngestionLagEventData,
  ): void;
}

type HostInterfacePort<K extends string> =
  K extends keyof AgentSessionHostExtensionRegistry
    ? AgentSessionHostExtensionRegistry[K] & AgentSessionInterfacePort
    : AgentSessionInterfacePort;

export type AgentSessionHostInterfacePort = HostInterfacePort<'interfacePort'>;

export interface AgentSessionOptions<
  TAppAdvisorRuntime = HostSessionOption<'appAdvisorRuntime'>,
  TPipelineEditorRuntime = HostSessionOption<'pipelineEditorRuntime'>,
  TInheritedCapabilityOverlay = HostSessionOption<'inheritedCapabilityOverlay'>,
  TPackageOverlay = PipelinePackageCapabilityOverlay,
> {
  cwd: string;
  managedDelegationSurface?: ManagedDelegationSurface;
  managedDelegationMode?: ManagedDelegationMode;
  managedDelegationMaxConcurrent?: number;
  managedDelegationMaxDepth?: number;
  managedDelegationLifetimeLimit?: number;
  selectedRepoId?: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  executionContext?: string;
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  sessionApprovalRules?: ApprovalRule[];
  codexProposalMode?: 'optional' | 'required';
  thinkingLevel?: ThinkingLevel;
  model?: ChatModel;
  selectedModel?: ChatModel;
  sdkSessionId?: string;
  agentSettings?: ClaudeSessionSettings;
  nativeHistory?: {
    readonly persist: false;
    readonly recoverHistory: (
      userMessageId: string | undefined,
    ) => Promise<string>;
    readonly forgetNativeConversation: () => Promise<void>;
  };
  codexReconstructionSeedId?: string;
  claudeForkSession?: boolean;
  claudeForkResumeAt?: string;
  claudeForkStartsFresh?: boolean;
  claudeRestartLostSession?: boolean;
  claudeForkToolResults?: ClaudeForkToolResult[];
  pluginSelections?: ChatTabPluginSelections;
  packageOverlay?: TPackageOverlay;
  accountResolution?: 'unattended';
  sharedConnectionWrites?: Readonly<Record<string, readonly string[]>>;
  artifactRepublishAutomationId?: string;
  inheritedCapabilityOverlay?: TInheritedCapabilityOverlay;
  applyGlobalPluginDefaults?: boolean;
  deferredToolsAllowed?: boolean;
  systemPromptAppend?: string;
  globalInstructionsBlock?: string;
  globalInstructionsSnapshot?: string;
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
  codexAppServerIdleTimeoutMinutes?: number;
  codexMultiAgentEnabled?: boolean;
  codexMaxConcurrentSubagents?: number | null;
  modelConfig?: AgentModelConfig;
  codexFastModeEnabled?: boolean;
  rtkEnabled?: boolean;
  assistantMode?: AssistantMode;
  toolProfileHash?: string;
  interfaceTools?: readonly InterfaceToolName[];
  appAdvisorRuntime?: TAppAdvisorRuntime;
  appAdvisorMemoryTools?: boolean;
  appAdvisorDecisionTool?: boolean;
  appAdvisorWorkTools?: boolean;
  pipelineEditorRuntime?: TPipelineEditorRuntime;
  aiCreditsRouting?: AiCreditsRoutingState;
  subscriptionBillingOverride?: boolean;
  accountProxyRouting?: 'proxy' | 'off';
  requiredAccountProxyConnectionId?: string;
}

export interface AgentSessionSendOptions {
  codexThinkingLevel?: ThinkingLevel;
  userInitiatedTurn?: boolean;
  attachments?: { baseDir: string; paths: readonly string[] };
  userMessageId?: string;
  lifecycleExecutionId?: string;
  onPromptCompleted?: () => Promise<void>;
  inMemoryAttachments?: readonly AgentSessionWorkflowAttachmentRef[];
}

export type ChatInputSubmitResult =
  | ChatInputAdmission
  | {
      kind: 'pending';
      attemptId: string;
      settlement?: Promise<ChatInputAdmission>;
    };

export interface SteeringTarget {
  sessionId: string;
  turnId?: string;
}

export interface TypedSteeringHandoff {
  expectedTurnId: string;
  canHandoff(): boolean;
}

export interface TypedSteerAppliedSettings {
  readonly provider: ChatSteeringCapabilities['provider'];
  readonly thinkingLevel: ThinkingLevel;
  readonly aiCreditsRouted: boolean;
  readonly serviceTier?: string;
  readonly contextWindow?: CodexContextWindowSetting;
}

export interface AgentSession {
  sendMessage(text: string, options?: AgentSessionSendOptions): void;
  getSteeringCapabilities?(): ChatSteeringCapabilities;
  getAppliedCodexContextWindow?(): CodexContextWindowSetting | undefined;
  getAppliedCodexThinkingLevel?(turnId: string): ThinkingLevel | undefined;
  getAppliedCodexAiCreditsRouted?(turnId: string): boolean | undefined;
  getAppliedCodexServiceTier?(turnId: string): string | undefined;
  getSteeringWorkingDirectory?(): string;
  getTypedSteerAppliedSettings?(
    turnId: string,
  ): TypedSteerAppliedSettings | undefined;
  getSteeringTarget?(): SteeringTarget | undefined;
  submitSteeringInput?(
    text: string,
    attemptId: string,
    userMessageId: string,
    target?: SteeringTarget,
    handoff?: TypedSteeringHandoff,
  ): Promise<ChatInputSubmitResult>;
  withdrawSteeringInput?(attemptId: string): Promise<ChatInputWithdrawal>;
  interruptWithPendingSweep?(): Promise<void>;
  hasPendingSteeringInput?(): boolean;
  isDisposed?(): boolean;
  getProviderSessionId?(): string | undefined;
  continuesConversation?(approvalMode: ApprovalMode): boolean;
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
  setFastMode?(enabled: boolean): Promise<void>;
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

export interface DelegationActivityEntry {
  readonly sessionKey: string;
  readonly live: number;
  readonly queued: number;
}

export const LIVE_DELEGATES_CHAT_REFUSAL =
  'Delegates are still running in this chat. Stop them first.';
export const LIVE_DELEGATES_REMOVAL_REFUSAL =
  'Delegates are still running here. Stop them first.';
export const AUTO_ARCHIVE_DEFERRED_FOR_DELEGATES =
  'Auto-archive is on. This chat will be archived after its delegates finish.';
export const BACKGROUND_WORK_CHAT_REFUSAL =
  'Background agents or workflows are still running in this chat. Stop them first.';
export const BACKGROUND_WORK_REMOVAL_REFUSAL =
  'Background agents or workflows are still running here. Stop them first.';
export const AUTO_ARCHIVE_DEFERRED_FOR_BACKGROUND_WORK =
  'Auto-archive is on. This chat will be archived after its background agents and workflows finish.';

export class LiveDelegationsError extends Error {
  readonly code = 'conflict';

  constructor(message: string) {
    super(message);
    this.name = 'LiveDelegationsError';
  }
}

export type CloseBlockReason = 'delegates' | 'background';

export interface DelegationLifecycle {
  isInstalled?(): boolean;
  needsScopeClose?(scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): boolean;
  shutdown(): Promise<void>;
  revoke?(
    harnessId?: string,
    options?: { readonly retainOnFailure?: boolean },
  ): Promise<void>;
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
    keepsRetiredSessionAtRevision?: number;
    reloadSession?: {
      readonly signal: AbortSignal;
      destroyIfCurrent?: (isStillMeant?: () => boolean) => Promise<void>;
    };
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
