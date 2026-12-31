import type { InvocableInventoryKind } from '@canopy/agent-transcript/chat-state/invocable-inventory';
/*
 * Internal bridge from moved Codex provider modules to `CodexProviderHostPort`
 * (CAN-9909, Lane 3 PR 5).
 *
 * Every function resolves `codexProviderHostPort()` lazily at call time so no
 * host service is captured at module load time and test resets work cleanly.
 */
import type {
  AgentChatTarget,
  AgentSessionInterfacePort,
  AgentSessionOptions,
  SessionProviderRunClassification,
  SessionProviderRunDescriptor,
  SessionProviderRunGeneration,
  UsageLimitedChatEntry,
} from '@canopy/core-runtime/node/agent/session';
import {
  codexProviderHostPort,
  type CodexHostExtension,
  type CodexAiCreditsAttributionContract,
  type CodexAiCreditsRoutingDecision,
  type CodexAmbientSecretEnvContract,
  type CodexChatEventDrop,
  type CodexConfigContract,
  type CodexDelegationChildNormalizerContract,
  type CodexDelegationCommandSpoolsContract,
  type CodexDelegationToolGroupContract,
  type CodexDelegationTranscriptRecorderContract,
  type CodexExecutionObservabilityIngest,
  type CodexGatewayModelEntryContract,
  type CodexProviderRunHandleContract,
  type CodexQuotaObservation,
  type CodexResolvedPluginsContract,
  type CodexRuntimeEnvironmentProfileContract,
  type CodexSkillUsageTrackerContract,
} from '@canopy/core-runtime/node/agent/providers/codex';
import type {
  AgentDelegationTranscript,
  AgentDelegationTranscriptItem,
} from '@canopy/protocol/delegation';
import type {
  AgentProviderType,
  AiCreditsRoutingState,
  ApprovalCheck,
  ApprovalEvaluation,
  ApprovalMode,
  ApprovalRequestDetails,
  ApprovalRule,
  ApprovalRuleTarget,
  ChatEvent,
  ChatIngestionLagEventData,
  ChatTabPluginSelections,
  McpQuestion,
  McpQuestionAnswer,
  PlanExitRequestEvent,
  PromptSuggestionEventData,
  WorktreeData,
  WorktreeGitFailedEvent,
  WorktreeGitReadyEvent,
  WorktreeNeedsRepairEvent,
} from '@canopy/desktop-shared/types';
import type { DelegationLiveClass } from '@canopy/desktop-shared/node/agent/delegation/live-frame-class';
import type { LocalDelegationContext } from '@canopy/desktop-shared/node/delegation/local-runner';
import type { DelegationParent } from '@canopy/desktop-shared/node/delegation/parent';
import type {
  DelegationTranscriptChange,
  DelegationTranscriptPort,
} from '@canopy/desktop-shared/node/delegation/transcript-port';
import type { CanopyInjectedToolKey } from '@canopy/execution-engine/lib/canopy-injected-tools';
import type { DynamicToolCallParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/DynamicToolCallParams';
import type { DynamicToolCallResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/DynamicToolCallResponse';
import type { DynamicToolSpec } from '@canopy/execution-engine/node/codex-runtime/generated/v2/DynamicToolSpec';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { AgentFailureClassification } from '@canopy/execution-engine/agent-failures';
import type { CodexHostToolPolicy } from '@canopy/execution-engine/node/codex-runtime';

type Port = ReturnType<typeof codexProviderHostPort>;

export type ChatEventDrop = CodexChatEventDrop;
export type ProviderRunGeneration = SessionProviderRunGeneration;
export type ProviderRunHandle = CodexProviderRunHandleContract;
export type CodexAmbientSecretEnv = CodexAmbientSecretEnvContract;
export type CodexRuntimeEnvironmentProfile =
  CodexRuntimeEnvironmentProfileContract;
export type ResolvedPlugins = CodexResolvedPluginsContract;
export type LedgerChatToolsSession = NonNullable<
  Awaited<ReturnType<Port['tools']['openLedgerChatTools']>>
>;
export type ManagedDelegationSession = Awaited<
  ReturnType<
    Awaited<
      ReturnType<Port['delegation']['loadDelegationService']>
    >['createManagedDelegationSession']
  >
>;
export type DelegationCommandSpools = CodexDelegationCommandSpoolsContract;
export type DelegationChildNormalizer =
  CodexDelegationChildNormalizerContract<DelegationTranscriptChange>;
export type DelegationTranscriptRecorder =
  CodexDelegationTranscriptRecorderContract;

export interface ApprovalOutcome {
  decision: 'allow' | 'deny';
  message?: string;
  stopTurn?: boolean;
  grantedByModeChange?: true;
}

export interface ApprovalCheckDisplay {
  signal?: AbortSignal;
  onAwaitingUser?: () => void;
  title: string;
  description?: string;
  details: ApprovalRequestDetails;
  suggestedTarget?: ApprovalRuleTarget;
  toolUseId?: string;
  subagentId?: string;
}

export interface ApprovalSessionHandle {
  check(
    check: ApprovalCheck,
    display: ApprovalCheckDisplay,
  ): Promise<ApprovalOutcome>;
  evaluate?(check: ApprovalCheck): Promise<ApprovalEvaluation['outcome']>;
  setMode(mode: ApprovalMode): void;
  policyContextKey?(): string;
  fileWriteNarrowingInFlight?(): boolean;
  reevaluatePendingApprovals(
    mode: ApprovalMode,
    previousMode?: ApprovalMode,
  ): Promise<void>;
  invalidatePending?(): void;
  /**
   * The Bot mode refusal for one tool call of this session's chat, or null
   * to proceed (CAN-10173); absent where no Bot mode binds the session.
   * With a `toolUseId`, a call the mode holds becomes an approval request.
   */
  botModeToolRefusal?(
    tool: string,
    input: unknown,
    toolUseId?: string,
  ): Promise<string | null> | null;
  dispose(): void;
}

interface AgentBrokerPortFallback {
  readonly createApprovalSession: (
    input: Record<string, unknown>,
  ) => ApprovalSessionHandle;
  readonly requestUserAnswers: (
    request: Record<string, unknown>,
  ) => Promise<McpQuestionAnswer[]>;
  readonly requestSecrets: (
    host: Record<string, unknown>,
    input: unknown,
    options?: unknown,
  ) => Promise<unknown>;
}

interface AgentInterfacePortFallback extends AgentSessionInterfacePort {
  readonly broker: AgentBrokerPort;
  publishPromptSuggestion(
    target: AgentChatTarget,
    data: PromptSuggestionEventData,
  ): void;
  publishIngestionLag(
    target: AgentChatTarget,
    data: ChatIngestionLagEventData,
  ): void;
  publishDelegationLive(
    target: AgentChatTarget,
    data: { delivery: string; liveClass: DelegationLiveClass },
  ): void;
  publishDelegationDetached(
    target: AgentChatTarget,
    data: {
      type: string;
      delegation: AgentDelegationTranscript;
      canopy_turn_user_message_id: string;
    },
  ): void;
  presentPlanExit(event: PlanExitRequestEvent): void;
  notifyWorktreeReady?(event: WorktreeGitReadyEvent): void;
  notifyWorktreeFailed?(event: WorktreeGitFailedEvent): void;
  notifyWorktreeNeedsRepair?(event: WorktreeNeedsRepairEvent): void;
  worktreeActionRuntime(
    input: Record<string, unknown>,
  ): Record<string, unknown>;
  createShowFilesLease?(): Record<string, unknown>;
}

interface CanopyInjectedToolContextFallback {
  toolUseId?: string;
  toolUseIdStable?: boolean;
  codexCallId?: string;
  signal?: AbortSignal;
  imageBudgetBytes?: number;
  invocationId?: string;
}

interface CanopyInjectedToolRuntimeFallback {
  authorizeInstalledItemUninstall?: (
    request: unknown,
    context?: CanopyInjectedToolContext,
  ) => Promise<boolean>;
  authorizeWatchCommand?: (input: {
    command: string;
    intervalSeconds: number;
    maxAttempts: number;
  }) => Promise<boolean>;
  requestUserAnswers(
    questions: McpQuestion[],
    options?: { toolUseId?: string; signal?: AbortSignal },
  ): Promise<McpQuestionAnswer[]>;
  requestSecrets?: (
    input: unknown,
    options?: { toolUseId?: string; signal?: AbortSignal },
  ) => Promise<unknown>;
  runWithSecrets?: ReturnType<
    Port['secrets']['agentSecretUseTools']
  >['runWithSecrets'];
  writeSecretsFile?: ReturnType<
    Port['secrets']['agentSecretUseTools']
  >['writeSecretsFile'];
  loadScriptOutput?: (input: {
    scriptId: string;
    repo?: string;
    maxLines?: number;
  }) => Promise<unknown>;
  loadPipelineYaml?: (
    request: Omit<
      Parameters<
        Port['tools']['sessionRuntime']['loadWorktreePipelineYaml']
      >[0],
      'projectId' | 'worktreeId'
    >,
  ) => Promise<unknown>;
  loadGitPreferences?: Port['tools']['sessionRuntime']['loadGitPreferences'];
  saveLocalMemory?: (
    request: Omit<
      Parameters<Port['tools']['sessionRuntime']['saveLocalMemory']>[0],
      'projectId' | 'worktreeId' | 'chatId' | 'sessionId' | 'provider'
    >,
  ) => Promise<unknown>;
  searchLocalMemory?: (
    request: Omit<
      Parameters<Port['tools']['sessionRuntime']['searchLocalMemory']>[0],
      'projectId' | 'worktreeId'
    >,
  ) => Promise<unknown>;
  readLocalMemory?: (
    request: Omit<
      Parameters<Port['tools']['sessionRuntime']['readLocalMemory']>[0],
      'projectId' | 'worktreeId'
    >,
  ) => Promise<unknown>;
  searchChats?: (
    request: Omit<
      Parameters<Port['tools']['sessionRuntime']['searchChats']>[0],
      'projectId' | 'worktreeId' | 'chatId'
    >,
  ) => Promise<unknown>;
  readChatExcerpt?: (
    request: Omit<
      Parameters<Port['tools']['sessionRuntime']['readChatExcerpt']>[0],
      'projectId' | 'worktreeId' | 'chatId'
    >,
  ) => Promise<unknown>;
  showFiles?: (
    files: unknown,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  showVisualHost?: Record<string, unknown>;
  getFileComments?: (input: { threadId?: string }) => Promise<unknown>;
  respondToFileComment?: (input: {
    threadId: string;
    body: string;
    resolve?: boolean;
  }) => Promise<unknown>;
  respondToReviewComment?: (input: {
    threadId: string;
    body: string;
    resolve: boolean;
  }) => Promise<{ ok: boolean; resolved?: boolean; error?: string }>;
  getReviewCommentThread?: (input: {
    threadId?: string;
  }) => Promise<{ ok: boolean; text: string; error?: string }>;
  deferredToolsRuntime?: {
    readonly scope?: AgentChatTarget;
    readonly providerType?: AgentProviderType;
    readonly interfaceMode?: 'canopy';
    readonly assistantMode?: 'default' | 'app-advisor' | 'pipeline-editor';
    readonly pluginSelections?: ChatTabPluginSelections;
    readonly allowed?: boolean;
  };
  worktreeActionRuntime?: Record<string, unknown>;
  /** `chatTurn`: the session's declaration (CAN-10162 C4), never stored. */
  worktreeWatcherRuntime?: AgentChatTarget & { readonly chatTurn: boolean };
  /** The chat whose turn runs every call, for the Bot mode gate (C4). */
  botModeChat?: AgentChatTarget & { readonly chatTurn: boolean };
  codeGraphRuntime?: { projectId: string; worktreeId: string };
  autoArchiveChat?: AgentChatTarget;
  ledgerRuntime?: Record<string, unknown>;
}

export interface LedgerChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly assistantMode?: 'default' | 'app-advisor' | 'pipeline-editor';
}

export interface InvocationTokenInventoryEntry {
  invocationKey: string;
  kind: InvocableInventoryKind;
  name?: string;
  sourceName?: string;
}

export type AccountProxyQuotaWait = (
  failure: AgentFailureClassification,
  signal?: AbortSignal,
) => Promise<void>;

export interface DelegationGitAccess {
  readonly gitPath?: string;
  readonly metadataRoots: readonly string[];
  readonly privateMetadataRoots: readonly string[];
  readonly runtimeRoots: readonly string[];
  readonly commandDirectories: readonly string[];
}

export interface DelegationNativePolicy {
  readonly cwd: string;
  readonly readRoots?: readonly string[];
  readonly gitAccess: DelegationGitAccess;
  writable(): boolean;
  instructions(harness?: 'claude' | 'codex'): string;
  authorizeMcp(
    server: string,
    tool: string,
    args: unknown,
    callId: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  authorizeAppTool(
    server: string,
    tool: string,
    readOnly: boolean,
    callId: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  codexSandboxWritesRevoked(): Promise<boolean>;
  /**
   * Whether the parent's policy denies network access to every host, as it
   * would a parent's own search. Hosted search runs outside app approvals, so
   * a Codex child then opens its thread with `web_search` off.
   */
  codexWebSearchDenied(): Promise<boolean>;
  policyContextKey(): string | undefined;
  codexSandboxWritesNarrowing(): boolean;
  prepareCodexSandboxWrites(): Promise<string[]>;
  setCodexTurnWrites(writes: boolean): void;
  observeCodex(method: string, params: Record<string, unknown>): void;
  approveCodex(
    method: string,
    request: Record<string, unknown>,
    requestSignal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
}

interface DelegateCanopyToolsFallback {
  readonly tools: readonly { readonly key: string }[];
  readonly surface?: string;
}

interface ChildLedgerToolsFallback {
  systemPrompt(): string;
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Lazy host-port forwarding functions
// ---------------------------------------------------------------------------

export function getApprovalRequestResolvedMessage(): string {
  return codexProviderHostPort().approvalsAndMcp.approvalRequestResolvedMessage;
}

export const logMainProcessWarn = (message: string, details?: unknown): void =>
  codexProviderHostPort().logging.warn(message, details);

export const logMainProcessError = (message: string, details?: unknown): void =>
  codexProviderHostPort().logging.error(message, details);

export const reportMainAppError = (
  error: unknown,
  context: { readonly source: string },
): void => codexProviderHostPort().logging.reportAppError(error, context);

export const rejectAllForSession = (sessionKey: string): void =>
  codexProviderHostPort().approvalsAndMcp.rejectAllPendingMcpRequestsForSession(
    sessionKey,
  );

export const deferredToolsReloadCoordinator = {
  hasActiveReload: (scope: AgentChatTarget): boolean =>
    codexProviderHostPort().approvalsAndMcp.deferredToolsReloadCoordinator.hasActiveReload(
      scope,
    ),
  markToolResultDelivered: (
    scope: AgentChatTarget,
    toolCallId: string,
  ): boolean | void =>
    codexProviderHostPort().approvalsAndMcp.deferredToolsReloadCoordinator.markToolResultDelivered(
      scope,
      toolCallId,
    ),
};

export const attachProviderRunEvent = <T extends object>(
  data: T,
  run: ProviderRunHandle,
  phase: 'running' | 'late',
): T =>
  codexProviderHostPort().observabilityAndTracking.providerRunReconciliation.attachProviderRunEvent(
    data,
    run,
    phase,
  );

export const classifyProviderRunEvent = (
  data: unknown,
  scope?: AgentChatTarget,
): SessionProviderRunClassification =>
  codexProviderHostPort().observabilityAndTracking.providerRunReconciliation.classifyProviderRunEvent(
    data,
    scope,
  );

export const copyProviderRunProvenance = <T extends object>(
  source: unknown,
  target: T,
): T =>
  codexProviderHostPort().observabilityAndTracking.providerRunReconciliation.copyProviderRunProvenance(
    source,
    target,
  );

export const createProviderRunGeneration = (
  scope: AgentChatTarget,
): ProviderRunGeneration =>
  codexProviderHostPort().observabilityAndTracking.providerRunReconciliation.createProviderRunGeneration(
    scope,
  );

export const getProviderRunDescriptor = (
  data: unknown,
): SessionProviderRunDescriptor | undefined =>
  codexProviderHostPort().observabilityAndTracking.providerRunReconciliation.getProviderRunDescriptor(
    data,
  );

export const observeProviderRunItem = (
  run: ProviderRunHandle,
  itemId: string,
  itemType: string,
): void =>
  codexProviderHostPort().observabilityAndTracking.providerRunReconciliation.observeProviderRunItem(
    run,
    itemId,
    itemType,
  );

export const pinProviderRun = (run: ProviderRunHandle): void =>
  codexProviderHostPort().observabilityAndTracking.providerRunReconciliation.pinProviderRun(
    run,
  );

export const registerProviderRun = (
  generation: ProviderRunGeneration,
  identity: Omit<ProviderRunHandle, 'generation'>,
): ProviderRunHandle =>
  codexProviderHostPort().observabilityAndTracking.providerRunReconciliation.registerProviderRun(
    generation,
    identity,
  );

export const retireProviderRunGeneration = (
  generation: ProviderRunGeneration,
): void =>
  codexProviderHostPort().observabilityAndTracking.providerRunReconciliation.retireProviderRunGeneration(
    generation,
  );

export const settleProviderRun = (run: ProviderRunHandle): void =>
  codexProviderHostPort().observabilityAndTracking.providerRunReconciliation.settleProviderRun(
    run,
  );

export const unpinProviderRun = (run: ProviderRunHandle): void =>
  codexProviderHostPort().observabilityAndTracking.providerRunReconciliation.unpinProviderRun(
    run,
  );

export const isRunWithSecretsSupported = (): boolean =>
  codexProviderHostPort().secrets.isRunWithSecretsSupported();

export const getVisualPreviewBudgets = (): {
  readonly codexResponseBytes: number;
  readonly codexTextBytes: number;
} => codexProviderHostPort().tools.visualPreviewBudgets;

export const executeCanopyInjectedTool = (
  canonicalKey: CanopyInjectedToolKey,
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<{
  readonly text: string;
  readonly isError?: boolean;
  readonly imageDataUrl?: string;
}> =>
  codexProviderHostPort().tools.executeCanopyInjectedTool(
    canonicalKey,
    rawArgs,
    runtime,
    context,
  );

export const createSkillUsageTracker = (
  origin: AgentChatTarget,
): CodexSkillUsageTrackerContract =>
  codexProviderHostPort().observabilityAndTracking.createSkillUsageTracker(
    origin,
  );

export const managedDelegationEnabled = (
  options: AgentSessionOptions,
): boolean =>
  codexProviderHostPort().delegation.managedDelegationEnabled(options);

export const getBuiltinAppPluginName = (): string =>
  codexProviderHostPort().plugins.builtinAppPluginName;

export const getMcpHttpProxyService = (): ReturnType<
  Port['approvalsAndMcp']['getMcpHttpProxyService']
> => codexProviderHostPort().approvalsAndMcp.getMcpHttpProxyService();

export const getExecutionObservabilityIngest =
  (): CodexExecutionObservabilityIngest =>
    codexProviderHostPort().observabilityAndTracking.getExecutionObservabilityIngest();

export const getAttentionTracker = (): ReturnType<
  Port['workspaceAndChat']['getAttentionTracker']
> => codexProviderHostPort().workspaceAndChat.getAttentionTracker();

export const noteChatSessionEvent = (
  target: AgentChatTarget,
  provider: AgentProviderType,
  event: unknown,
): ReturnType<Port['workspaceAndChat']['noteChatSessionEvent']> =>
  codexProviderHostPort().workspaceAndChat.noteChatSessionEvent(
    target,
    provider,
    event,
  );

export const commitPendingPlanExit = (
  event: PlanExitRequestEvent,
): Promise<void> =>
  codexProviderHostPort().workspaceAndChat.commitPendingPlanExit(event);

export const commitCodexRepairThreadId = (
  target: AgentChatTarget,
  sourceId: string,
  replacementId: string,
  canCommit: () => boolean,
): Promise<boolean> =>
  codexProviderHostPort().workspaceAndChat.commitCodexRepairThreadId(
    target,
    sourceId,
    replacementId,
    canCommit,
  );

export const isCodexSubagentTerminalEvent = (
  data: unknown,
  rootThreadId?: string,
): boolean =>
  codexProviderHostPort().observabilityAndTracking.isCodexSubagentTerminalEvent(
    data,
    rootThreadId,
  );

export const isRootTerminalChatEventData = (
  data: unknown,
  codexRootThreadId?: string,
  codexRootTurnId?: string,
): boolean =>
  codexProviderHostPort().observabilityAndTracking.isRootTerminalChatEventData(
    data,
    codexRootThreadId,
    codexRootTurnId,
  );

export const readCodexRootThreadId = (data: unknown): string | undefined =>
  codexProviderHostPort().observabilityAndTracking.readCodexRootThreadId(data);

export const recordChatEventDropped = (drop: ChatEventDrop): void =>
  codexProviderHostPort().observabilityAndTracking.recordChatEventDropped(drop);

export const recordUsageLimitedChat = (
  entry: UsageLimitedChatEntry,
): Promise<void> =>
  codexProviderHostPort().observabilityAndTracking.recordUsageLimitedChat(
    entry,
  );

export const buildUsageLimitedEntry = (
  input: Parameters<
    Port['observabilityAndTracking']['buildUsageLimitedEntry']
  >[0],
): UsageLimitedChatEntry =>
  codexProviderHostPort().observabilityAndTracking.buildUsageLimitedEntry(
    input,
  );

export const buildAccountProxyUsageLimitedEntry = (
  input: Parameters<
    Port['observabilityAndTracking']['buildAccountProxyUsageLimitedEntry']
  >[0],
  event: unknown,
): UsageLimitedChatEntry | null =>
  codexProviderHostPort().observabilityAndTracking.buildAccountProxyUsageLimitedEntry(
    input,
    event,
  );

export const classifyAccountChangeResumeReason = (
  provider: AgentProviderType,
  event: unknown,
  accountScope: 'native' | 'ai_credits' | 'local',
): string | null =>
  codexProviderHostPort().observabilityAndTracking.classifyAccountChangeResumeReason(
    provider,
    event,
    accountScope,
  );

export const resolveCodexAccountModelAccessFailure = (input: {
  readonly error: string | undefined;
  readonly codexErrorInfo?: unknown;
  readonly owner: WorkOwner | undefined;
  readonly turnModel?: string;
}): ReturnType<
  Port['modelGatewayAndRouting']['resolveCodexAccountModelAccessFailure']
> =>
  codexProviderHostPort().modelGatewayAndRouting.resolveCodexAccountModelAccessFailure(
    input,
  );

export const resolveWorkspaceRecordingSnapshot = (
  projectId: string,
): ReturnType<Port['workspaceAndChat']['resolveWorkspaceRecordingSnapshot']> =>
  codexProviderHostPort().workspaceAndChat.resolveWorkspaceRecordingSnapshot(
    projectId,
  );

export const resolveCodexRuntimeEnvironmentProfile = (request: {
  readonly runtime: 'agent';
  readonly workspaceId?: string;
}): CodexRuntimeEnvironmentProfile =>
  codexProviderHostPort().workspaceAndChat.resolveCodexRuntimeEnvironmentProfile(
    request,
  );

export const isCoworkWorkspace = (projectId: string): boolean =>
  codexProviderHostPort().workspaceAndChat.isCoworkWorkspace(projectId);

export const isCodeGraphAvailableForWorkspace = (projectId: string): boolean =>
  codexProviderHostPort().workspaceAndChat.isCodeGraphAvailableForWorkspace(
    projectId,
  );

export const chatVisualsEligible = (
  target: Parameters<Port['workspaceAndChat']['chatVisualsEligible']>[0],
): boolean =>
  codexProviderHostPort().workspaceAndChat.chatVisualsEligible(target);

export const readLocalMemoryEnabledPreference = (): Promise<boolean> =>
  codexProviderHostPort().workspaceAndChat.readLocalMemoryEnabledPreference();

export const bindInMemoryAttachments = (
  ...args: Parameters<Port['workspaceAndChat']['bindInMemoryAttachments']>
): void =>
  codexProviderHostPort().workspaceAndChat.bindInMemoryAttachments(...args);

export const getMockLlmOrigin = (): string | null =>
  codexProviderHostPort().modelGatewayAndRouting.getMockLlmOrigin();

export const checkModelGatewayRoute = (
  modelId: string | undefined,
  owner: WorkOwner | undefined,
): ReturnType<Port['modelGatewayAndRouting']['checkModelGatewayRoute']> =>
  codexProviderHostPort().modelGatewayAndRouting.checkModelGatewayRoute(
    modelId,
    owner,
  );

export const captureSessionWorkOwner = (session: AgentSessionOptions): void =>
  codexProviderHostPort().workOwner.captureSessionWorkOwner(session);

export const resolveSessionWorkOwner = (
  session: AgentSessionOptions,
): Promise<WorkOwner | undefined> =>
  codexProviderHostPort().workOwner.resolveSessionWorkOwner(session);

export const resolveAccountProxySessionRoute = (options: {
  readonly harness: 'codex';
  readonly model: string | undefined;
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly workspaceId?: string;
  readonly worktreeId?: string;
  readonly requiredConnectionId?: string;
  readonly signal?: AbortSignal;
  readonly checkpointQuota?: boolean;
  readonly resolveWorkOwner: () => Promise<WorkOwner | undefined>;
}): ReturnType<Port['accountProxy']['resolveAccountProxySessionRoute']> =>
  codexProviderHostPort().accountProxy.resolveAccountProxySessionRoute(options);

export const watchAccountProxySwitches = (
  sessionId: string,
  emit: (event: unknown) => void | Promise<void>,
): (() => void) =>
  codexProviderHostPort().accountProxy.watchAccountProxySwitches(
    sessionId,
    emit,
  );

export const isProviderNativelyAuthenticated = (
  provider: 'claude' | 'codex',
  reason: string,
): Promise<boolean> =>
  codexProviderHostPort().auth.isProviderNativelyAuthenticated(
    provider,
    reason,
  );

export const isProviderNativelyAuthenticatedBeforeRefusal = (
  provider: 'claude' | 'codex',
  reason: string,
): Promise<boolean> =>
  codexProviderHostPort().auth.isProviderNativelyAuthenticatedBeforeRefusal(
    provider,
    reason,
  );

export const isProviderNativelyAuthenticatedForRouting = (
  provider: 'claude' | 'codex',
  reason: string,
): Promise<boolean> =>
  codexProviderHostPort().auth.isProviderNativelyAuthenticatedForRouting(
    provider,
    reason,
  );

export const peekProviderAccountIdentity = (
  provider: 'claude' | 'codex',
): ReturnType<Port['auth']['peekProviderAccountIdentity']> =>
  codexProviderHostPort().auth.peekProviderAccountIdentity(provider);

export const refreshProviderAuthAfterNativeFailure = (
  provider: 'claude' | 'codex',
  nowMs?: number,
): boolean =>
  codexProviderHostPort().auth.refreshProviderAuthAfterNativeFailure(
    provider,
    nowMs,
  );

export const agentSecretUseTools = (
  host: Parameters<Port['secrets']['agentSecretUseTools']>[0],
): ReturnType<Port['secrets']['agentSecretUseTools']> =>
  codexProviderHostPort().secrets.agentSecretUseTools(host);

export const ambientSecretModeChanged = (
  scope: AgentChatTarget,
): Promise<void> =>
  codexProviderHostPort().secrets.ambientSecretModeChanged(scope);

export const openCodexAmbientSecretEnv = (input: {
  readonly scope: AgentChatTarget;
  readonly getApprovalMode: () => ApprovalMode;
  readonly restart: () => boolean;
}): Promise<CodexAmbientSecretEnv> =>
  codexProviderHostPort().secrets.openCodexAmbientSecretEnv(input);

export const createShowVisualHost = (input: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  cwd: string;
}): ReturnType<Port['tools']['createShowVisualHost']> =>
  codexProviderHostPort().tools.createShowVisualHost(input);

export const requestShowFilesThroughLease = (
  input: Parameters<Port['tools']['requestShowFilesThroughLease']>[0],
  options?: { signal?: AbortSignal },
): ReturnType<Port['tools']['requestShowFilesThroughLease']> =>
  codexProviderHostPort().tools.requestShowFilesThroughLease(input, options);

export const mayExposeLedgerTools = (target: LedgerChatTarget): boolean =>
  codexProviderHostPort().tools.mayExposeLedgerTools(target);

export const openLedgerChatTools = (
  options: Parameters<Port['tools']['openLedgerChatTools']>[0],
): ReturnType<Port['tools']['openLedgerChatTools']> =>
  codexProviderHostPort().tools.openLedgerChatTools(options);

export const buildLedgerPlanModeInstruction = (
  ...args: Parameters<Port['tools']['buildLedgerPlanModeInstruction']>
): string =>
  codexProviderHostPort().tools.buildLedgerPlanModeInstruction(...args);

export const handleAppAdvisorDynamicToolCall = (
  params: DynamicToolCallParams,
  runtime: NonNullable<AgentSessionOptions['appAdvisorRuntime']>,
  context?: Parameters<Port['tools']['handleAppAdvisorDynamicToolCall']>[2],
): Promise<DynamicToolCallResponse> =>
  codexProviderHostPort().tools.handleAppAdvisorDynamicToolCall(
    params,
    runtime,
    context,
  );

export const handlePipelineEditorDynamicToolCall = (
  params: DynamicToolCallParams,
  runtime: NonNullable<AgentSessionOptions['pipelineEditorRuntime']>,
  context?: { signal?: AbortSignal },
): Promise<DynamicToolCallResponse> =>
  codexProviderHostPort().tools.handlePipelineEditorDynamicToolCall(
    params,
    runtime,
    context,
  );

export const authorizeInstalledItemUninstall = (
  ...args: Parameters<Port['tools']['authorizeInstalledItemUninstall']>
): Promise<boolean> =>
  codexProviderHostPort().tools.authorizeInstalledItemUninstall(...args);

export const getFileCommentsInSession = (
  ...args: Parameters<
    Port['tools']['sessionRuntime']['getFileCommentsInSession']
  >
): ReturnType<Port['tools']['sessionRuntime']['getFileCommentsInSession']> =>
  codexProviderHostPort().tools.sessionRuntime.getFileCommentsInSession(
    ...args,
  );
export const loadGitPreferences = (
  ...args: Parameters<Port['tools']['sessionRuntime']['loadGitPreferences']>
): ReturnType<Port['tools']['sessionRuntime']['loadGitPreferences']> =>
  codexProviderHostPort().tools.sessionRuntime.loadGitPreferences(...args);
export const loadWorktreePipelineYaml = (
  ...args: Parameters<
    Port['tools']['sessionRuntime']['loadWorktreePipelineYaml']
  >
): ReturnType<Port['tools']['sessionRuntime']['loadWorktreePipelineYaml']> =>
  codexProviderHostPort().tools.sessionRuntime.loadWorktreePipelineYaml(
    ...args,
  );
export const loadWorktreeScriptOutput = (
  ...args: Parameters<
    Port['tools']['sessionRuntime']['loadWorktreeScriptOutput']
  >
): ReturnType<Port['tools']['sessionRuntime']['loadWorktreeScriptOutput']> =>
  codexProviderHostPort().tools.sessionRuntime.loadWorktreeScriptOutput(
    ...args,
  );
export const saveLocalMemory = (
  ...args: Parameters<Port['tools']['sessionRuntime']['saveLocalMemory']>
): ReturnType<Port['tools']['sessionRuntime']['saveLocalMemory']> =>
  codexProviderHostPort().tools.sessionRuntime.saveLocalMemory(...args);
export const searchLocalMemory = (
  ...args: Parameters<Port['tools']['sessionRuntime']['searchLocalMemory']>
): ReturnType<Port['tools']['sessionRuntime']['searchLocalMemory']> =>
  codexProviderHostPort().tools.sessionRuntime.searchLocalMemory(...args);
export const searchChats = (
  ...args: Parameters<Port['tools']['sessionRuntime']['searchChats']>
): ReturnType<Port['tools']['sessionRuntime']['searchChats']> =>
  codexProviderHostPort().tools.sessionRuntime.searchChats(...args);
export const readChatExcerpt = (
  ...args: Parameters<Port['tools']['sessionRuntime']['readChatExcerpt']>
): ReturnType<Port['tools']['sessionRuntime']['readChatExcerpt']> =>
  codexProviderHostPort().tools.sessionRuntime.readChatExcerpt(...args);
export const readLocalMemory = (
  ...args: Parameters<Port['tools']['sessionRuntime']['readLocalMemory']>
): ReturnType<Port['tools']['sessionRuntime']['readLocalMemory']> =>
  codexProviderHostPort().tools.sessionRuntime.readLocalMemory(...args);
export const respondToFileCommentInSession = (
  ...args: Parameters<
    Port['tools']['sessionRuntime']['respondToFileCommentInSession']
  >
): ReturnType<
  Port['tools']['sessionRuntime']['respondToFileCommentInSession']
> =>
  codexProviderHostPort().tools.sessionRuntime.respondToFileCommentInSession(
    ...args,
  );

export const codexAggregateSkillInvocationNamesForRefs = (
  skillRefs: readonly { sourceId: string; skillName: string }[],
  warnings?: string[],
): Map<string, string> =>
  codexProviderHostPort().plugins.codexAggregateSkillInvocationNamesForRefs(
    skillRefs,
    warnings,
  );
export const resolveEffectivePluginSelectionRefs = (
  selections: ChatTabPluginSelections,
  warnings?: string[],
): ReturnType<Port['plugins']['resolveEffectivePluginSelectionRefs']> =>
  codexProviderHostPort().plugins.resolveEffectivePluginSelectionRefs(
    selections,
    warnings,
  );
export const resolvePlugins = (
  selections: ChatTabPluginSelections,
  projectId: string,
  worktreeId: string,
  chatId: string,
  options?: Record<string, unknown>,
): Promise<ResolvedPlugins> =>
  codexProviderHostPort().plugins.resolvePlugins(
    selections,
    projectId,
    worktreeId,
    chatId,
    options,
  );
export const resolveEffectiveChatPluginContext = (
  selections: ChatTabPluginSelections | undefined,
  target: Parameters<Port['plugins']['resolveEffectiveChatPluginContext']>[1],
  options?: Parameters<Port['plugins']['resolveEffectiveChatPluginContext']>[2],
): ReturnType<Port['plugins']['resolveEffectiveChatPluginContext']> =>
  codexProviderHostPort().plugins.resolveEffectiveChatPluginContext(
    selections,
    target,
    options,
  );
export const loadCachedInventory = (): ReturnType<
  Port['plugins']['loadCachedInventory']
> => codexProviderHostPort().plugins.loadCachedInventory();
export const matchInvocationEntry = <T extends InvocationTokenInventoryEntry>(
  token: string,
  entries: readonly T[],
): T | undefined =>
  codexProviderHostPort().plugins.matchInvocationEntry(token, entries);
export const normalizeInvocationToken = (
  text: string,
  entries: readonly InvocationTokenInventoryEntry[],
): string =>
  codexProviderHostPort().plugins.normalizeInvocationToken(text, entries);

export const clearSessionProxyFailure = (sessionKey: string): void =>
  codexProviderHostPort().aiCredits.clearSessionProxyFailure(sessionKey);
export const clearSessionStreamOutcome = (sessionKey: string): void =>
  codexProviderHostPort().aiCredits.clearSessionStreamOutcome(sessionKey);
export const consumeLocalStreamInterruption = (
  sessionKey: string,
  turnStartedAt: number,
  now?: number,
): ReturnType<Port['aiCredits']['consumeLocalStreamInterruption']> =>
  codexProviderHostPort().aiCredits.consumeLocalStreamInterruption(
    sessionKey,
    turnStartedAt,
    now,
  );
export const consumeSessionProxyFailure = (
  sessionKey: string,
): ReturnType<Port['aiCredits']['consumeSessionProxyFailure']> =>
  codexProviderHostPort().aiCredits.consumeSessionProxyFailure(sessionKey);
export const isCodexStreamDisconnectFailure = (data: unknown): boolean =>
  codexProviderHostPort().aiCredits.isCodexStreamDisconnectFailure(data);
export const detectAiCreditsNoBillingSource = (value: unknown): boolean =>
  codexProviderHostPort().aiCredits.detectAiCreditsNoBillingSource(value);
export const markProviderQuotaReached = (
  provider: AgentProviderType,
  resetsAt: number | undefined,
  observation: CodexQuotaObservation,
): void =>
  codexProviderHostPort().aiCredits.markProviderQuotaReached(
    provider,
    resetsAt,
    observation,
  );
export const startQuotaObservation = (
  startedAt?: number,
): CodexQuotaObservation =>
  codexProviderHostPort().aiCredits.startQuotaObservation(startedAt);

export const buildCodexProxyConfigObject = (
  entry: CodexGatewayModelEntryContract,
  proxyBaseUrl: string,
  attribution?: CodexAiCreditsAttributionContract,
): CodexConfigContract =>
  codexProviderHostPort().aiCredits.buildCodexProxyConfigObject(
    entry,
    proxyBaseUrl,
    attribution,
  );
export const buildOrgGatewayCodexBaseUrl = (baseUrl: string): string =>
  codexProviderHostPort().aiCredits.buildOrgGatewayCodexBaseUrl(baseUrl);
export const orgGatewayInferenceAdapterOption = (
  entry: Pick<CodexGatewayModelEntryContract, 'baseUrl' | 'gatewayKind'>,
): ReturnType<Port['aiCredits']['orgGatewayInferenceAdapterOption']> =>
  codexProviderHostPort().aiCredits.orgGatewayInferenceAdapterOption(entry);
export const buildProxyBaseUrl = (
  cloudBaseUrl: string,
  harness: 'claude' | 'codex',
): string =>
  codexProviderHostPort().aiCredits.buildProxyBaseUrl(cloudBaseUrl, harness);
export const resolveSessionAiCreditsAttribution = (
  session: AgentSessionOptions,
): ReturnType<Port['aiCredits']['resolveSessionAiCreditsAttribution']> =>
  codexProviderHostPort().aiCredits.resolveSessionAiCreditsAttribution(session);
export const emitAiCreditsRoutingStatus = (
  emit: (data: unknown) => void | Promise<void>,
  provider: AgentProviderType,
  active: boolean,
  accountProxyRouted?: boolean,
): void | Promise<void> =>
  codexProviderHostPort().aiCredits.emitAiCreditsRoutingStatus(
    emit,
    provider,
    active,
    accountProxyRouted,
  );
export const emitAiCreditsUsageLimitReached = (
  emit: (data: unknown) => void | Promise<void>,
  provider: AgentProviderType,
  resetsAt?: number,
): void | Promise<void> =>
  codexProviderHostPort().aiCredits.emitAiCreditsUsageLimitReached(
    emit,
    provider,
    resetsAt,
  );
export const emitAiCreditsNoBillingSource = (
  emit: (data: unknown) => void | Promise<void>,
  provider: AgentProviderType,
): void | Promise<void> =>
  codexProviderHostPort().aiCredits.emitAiCreditsNoBillingSource(
    emit,
    provider,
  );
export const getAiCreditsRoutingContext = (
  options?:
    | { readonly owner?: WorkOwner; readonly forceRefresh?: boolean }
    | boolean,
): ReturnType<Port['aiCredits']['getAiCreditsRoutingContext']> =>
  codexProviderHostPort().aiCredits.getAiCreditsRoutingContext(options);
export const hasUserSuppliedProviderCredential = (
  provider: 'claude' | 'codex',
  workspaceId?: string,
  environmentRuntime?: 'agent' | 'pipeline',
): boolean =>
  codexProviderHostPort().aiCredits.hasUserSuppliedProviderCredential(
    provider,
    workspaceId,
    environmentRuntime,
  );
export const isAiCreditsChosenOverAccountProxy = (
  aiCreditsRouting?: AiCreditsRoutingState,
  subscriptionBillingOverride?: boolean,
): boolean =>
  codexProviderHostPort().aiCredits.isAiCreditsChosenOverAccountProxy(
    aiCreditsRouting,
    subscriptionBillingOverride,
  );
export const resolveAiCreditsRoutingDecision = (
  aiCreditsRouting: AiCreditsRoutingState | undefined,
  provider: AgentProviderType,
  checkNativeAuth: () => Promise<boolean>,
  subscriptionBillingOverride?: boolean,
): Promise<CodexAiCreditsRoutingDecision> =>
  codexProviderHostPort().aiCredits.resolveAiCreditsRoutingDecision(
    aiCreditsRouting,
    provider,
    checkNativeAuth,
    subscriptionBillingOverride,
  );
export const resolveGatewayModelEntry = (
  modelId: string | undefined,
): ReturnType<Port['aiCredits']['resolveGatewayModelEntry']> =>
  codexProviderHostPort().aiCredits.resolveGatewayModelEntry(modelId);
export const routingAttemptOf = (
  decision: CodexAiCreditsRoutingDecision,
): ReturnType<Port['aiCredits']['routingAttemptOf']> =>
  codexProviderHostPort().aiCredits.routingAttemptOf(decision);
export const resolveOrgGatewayCredential = (
  entry: CodexGatewayModelEntryContract,
  owner: WorkOwner | undefined,
): ReturnType<Port['aiCredits']['resolveOrgGatewayCredential']> =>
  codexProviderHostPort().aiCredits.resolveOrgGatewayCredential(entry, owner);
export const markOrgGatewayCredentialRejected = (
  organizationId: string,
  status: 401 | 403,
  credentialVersion?: string,
  expectedAccountId?: string,
): Promise<void> =>
  codexProviderHostPort().aiCredits.markOrgGatewayCredentialRejected(
    organizationId,
    status,
    credentialVersion,
    expectedAccountId,
  );

// Delegation bridge helpers
export const createCodexDelegateTools = (options: {
  readonly delegation?: DelegationParent;
  readonly appTools?: DelegateCanopyTools;
  readonly ledger?: ChildLedgerTools;
  readonly authorizeLedger?: (
    tool: string,
    readOnly: boolean,
    callId: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  readonly threadId: string;
}):
  | { readonly specs: DynamicToolSpec[]; readonly policy: CodexHostToolPolicy }
  | undefined => {
  const group: CodexDelegationToolGroupContract | undefined =
    codexProviderHostPort().delegation.createCodexDelegateTools(options);
  return group;
};

export const childDelegationGuidance = (
  parent: DelegationParent | undefined,
): string => codexProviderHostPort().delegation.childDelegationGuidance(parent);

export const childLedgerGuidance = (
  ledger: ChildLedgerTools | undefined,
): string => codexProviderHostPort().delegation.childLedgerGuidance(ledger);

export const retainChildLedgerTools = (
  context: LocalDelegationContext,
  delegation: DelegationParent | undefined,
  open:
    | ((
        context: LocalDelegationContext,
      ) => Promise<ChildLedgerTools | undefined>)
    | undefined,
): Promise<ChildLedgerTools | undefined> =>
  codexProviderHostPort().delegation.retainChildLedgerTools(
    context,
    delegation,
    open,
  );

export const delegateAppToolGuidance = (
  appTools: DelegateCanopyTools | undefined,
  harness: 'codex',
): string =>
  codexProviderHostPort().delegation.delegateAppToolGuidance(appTools, harness);

export const createDefaultCommandOutputSpools = (): DelegationCommandSpools =>
  codexProviderHostPort().delegation.createDefaultCommandOutputSpools();

export const createDelegationChildNormalizer = (
  ...args: Parameters<Port['delegation']['createDelegationChildNormalizer']>
): DelegationChildNormalizer =>
  codexProviderHostPort().delegation.createDelegationChildNormalizer(...args);

export const createDelegationTranscriptRecorder = (
  limits?: Readonly<{ items: number; itemBytes: number; totalBytes: number }>,
): DelegationTranscriptRecorder =>
  codexProviderHostPort().delegation.createDelegationTranscriptRecorder(limits);

export const getDelegationStreamPreviewLimits = (): Readonly<{
  items: number;
  itemBytes: number;
  totalBytes: number;
}> => codexProviderHostPort().delegation.delegationStreamPreviewLimits;

export const buildCodexDelegationPermissionProfiles = (
  options: Parameters<
    Port['delegation']['buildCodexDelegationPermissionProfiles']
  >[0],
): Record<string, JsonValue | undefined> =>
  codexProviderHostPort().delegation.buildCodexDelegationPermissionProfiles(
    options,
  );

export type {
  AgentDelegationTranscriptItem,
  ApprovalMode,
  ApprovalRule,
  ChatEvent,
  DynamicToolSpec,
  JsonValue,
  McpQuestion,
  McpQuestionAnswer,
  WorktreeData,
  DelegationTranscriptChange,
  DelegationTranscriptPort,
};

export type AgentInterfacePort = CodexHostExtension<
  'agentInterfacePort',
  AgentInterfacePortFallback
>;

export type CanopyInjectedToolRuntime = CodexHostExtension<
  'canopyInjectedToolRuntime',
  CanopyInjectedToolRuntimeFallback
>;

export type CanopyInjectedToolContext = CodexHostExtension<
  'canopyInjectedToolContext',
  CanopyInjectedToolContextFallback
>;

export type DelegateCanopyTools = CodexHostExtension<
  'delegateCanopyTools',
  DelegateCanopyToolsFallback
>;

export type ChildLedgerTools = CodexHostExtension<
  'childLedgerTools',
  ChildLedgerToolsFallback
>;

export type AgentBrokerPort = CodexHostExtension<
  'agentBrokerPort',
  AgentBrokerPortFallback
>;
