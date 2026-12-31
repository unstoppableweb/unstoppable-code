import type {
  AgentAuditEntry,
  AgentAuditInterfaceToolCall,
  AgentAuditProvider,
  AgentAuditStatus,
  AgentTranscriptInjectedPrompt,
  UsageMetricEvent,
} from '@canopy/protocol/observability';
import type { OpenAiPricingResponseV1 } from '@canopy/protocol/openai-pricing';

export type ObservabilityOperationName =
  | 'canopy.chat_turn'
  | 'canopy.agent_task';

export type ObservabilityOperationFailureReason =
  | 'error'
  | 'abandoned'
  | 'other';

export type ObservabilityInstrumentationContext = Record<
  string,
  string | number | boolean | null | undefined
>;

export interface ObservabilityOperationOptions {
  operationKey?: string;
  context?: ObservabilityInstrumentationContext;
}

export interface ObservabilityInstrumentationPort {
  startOperation(
    name: ObservabilityOperationName,
    options?: ObservabilityOperationOptions,
  ): void;
  succeedOperation(
    name: ObservabilityOperationName,
    options?: ObservabilityOperationOptions,
  ): void;
  failOperation(
    name: ObservabilityOperationName,
    failureReason: ObservabilityOperationFailureReason,
    options?: ObservabilityOperationOptions,
  ): void;
  captureError(
    error: unknown,
    options?: { context?: ObservabilityInstrumentationContext },
  ): void;
}

export interface ObservabilityProviderAccountIdentity {
  providerAccountKey: string;
  accountEmail: string;
  planType: string | null;
}

export type ObservabilityBillingAccountKind =
  | 'subscription'
  | 'api_key'
  | 'bedrock'
  | 'unknown';

export type ObservabilityAccountProvider = Extract<
  AgentAuditProvider,
  'claude' | 'codex'
>;

export interface ObservabilityProviderAccountPort {
  peekIdentity(
    provider: ObservabilityAccountProvider,
  ): ObservabilityProviderAccountIdentity | null;
  peekBillingAccountKind(
    provider: ObservabilityAccountProvider,
  ): ObservabilityBillingAccountKind;
  warmIdentity(provider: ObservabilityAccountProvider, reason: string): void;
}

export interface ObservabilityPricingState {
  payload?: OpenAiPricingResponseV1;
  fetchedAt?: string;
  loadedFrom: 'memory' | 'disk' | 'network' | 'none';
  stale: boolean;
}

export interface ObservabilityPricingPort {
  current(): ObservabilityPricingState;
  prewarm(): void;
}

export interface ObservabilityHostServices {
  readonly instrumentation: ObservabilityInstrumentationPort;
  readonly accounts: ObservabilityProviderAccountPort;
  readonly pricing: ObservabilityPricingPort;
  readAuditRetentionDays(): Promise<number | undefined>;
}

export interface ObservedTaskUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  totalCostUsd?: number;
  messageCount?: number;
  assistantMessageCount?: number;
  reasoningOutputTokens?: number;
}

export type ObservedTaskPatch = Partial<
  Pick<
    AgentAuditEntry,
    | 'sdkSessionId'
    | 'model'
    | 'provider'
    | 'modelSource'
    | 'executionHarness'
    | 'chatMode'
    | 'serviceTier'
    | 'aiCreditsRouted'
    | 'modelGatewayRouted'
    | 'attempt'
    | 'rootPipelineExecutionId'
  >
>;

export interface PipelineStepOutputObservation {
  executionId: string;
  jobId: string;
  stepId: string;
  attempt: number;
  iteration?: number;
  recovery?: number;
  data: string;
}

export interface ExecutionObservabilityIngest<
  TPipelineState = unknown,
  TAppDiagnostic = unknown,
> {
  startObservedTask(key: string, entry: AgentAuditEntry): void;
  updateObservedTask(key: string, patch: ObservedTaskPatch): void;
  finalizeObservedTask(
    key: string,
    status: AgentAuditStatus,
    error?: string,
    usage?: ObservedTaskUsage,
  ): void;
  interruptMatchingEntries(prefix: string): void;
  syncPipelineExecutionState(state: TPipelineState): void;
  observePipelineOutput(event: PipelineStepOutputObservation): void;
  recordUsageMetricEvent(event: UsageMetricEvent): void;
  recordAppDiagnostic(record: TAppDiagnostic): void;
}

export interface AgentObservabilityHostTypes {
  turnStart: unknown;
  steeringInput: unknown;
  transcriptSeed: unknown;
  createdPullRequest: unknown;
  sessionDiagnostic: unknown;
}

export interface CanonicalChatTurnDuration {
  turnId: string;
  userMessageId?: string;
  durationMs: number;
  pausedMs: number;
}

export interface ChatTurnAuditOwner {
  expectedUserMessageId?: string;
  expectedExecutionTurnId?: string;
}

export interface AgentObservabilityIngest<
  T extends AgentObservabilityHostTypes = AgentObservabilityHostTypes,
> {
  startChatTurn(options: T['turnStart']): void;
  observeChatEvent(
    projectId: string,
    worktreeId: string,
    chatId: string,
    data: unknown,
    owner?: ChatTurnAuditOwner,
  ): void;
  completeChatTurn(
    projectId: string,
    worktreeId: string,
    chatId: string,
    status: AgentAuditStatus,
    error?: string,
    options?: ChatTurnAuditOwner & { setupFailure?: boolean },
  ): void;
  pauseChatTurn(projectId: string, worktreeId: string, chatId: string): void;
  resumeChatTurn(projectId: string, worktreeId: string, chatId: string): void;
  recordCanonicalTurnDuration(
    projectId: string,
    worktreeId: string,
    chatId: string,
    turn: CanonicalChatTurnDuration,
  ): void;
  noteInterfaceToolCallDelivered(
    projectId: string,
    worktreeId: string,
    chatId: string,
    callId: string,
  ): void;
  recordInterfaceToolCall(
    projectId: string,
    worktreeId: string,
    chatId: string,
    call: AgentAuditInterfaceToolCall,
  ): void;
  recordInjectedPromptForOpenChatTurn(
    projectId: string,
    worktreeId: string,
    chatId: string,
    prompt: AgentTranscriptInjectedPrompt,
  ): void;
  observeSteeringInput(options: T['steeringInput']): void;
  setChatTurnServedModel(sessionKey: string, model: string): void;
  setChatTurnAccountProxyRouted(sessionKey: string, routed: boolean): void;
  beginClaudeQuery(
    queryId: string,
    startedFrom?: { sessionId: string; fork: boolean },
  ): void;
  endClaudeQuery(queryId: string): void;
  seedTranscript(key: string, seed: T['transcriptSeed']): void;
  appendTranscriptRecord(key: string, payload: unknown): void;
  observeClaudeEvent(
    key: string,
    data: Record<string, unknown>,
    provider: 'claude' | 'ollama' | 'copilot' | 'opencode' | 'antigravity',
  ): void;
  appendFinalizedChatTranscriptRecord(
    projectId: string,
    worktreeId: string,
    chatId: string,
    payload: unknown,
  ): Promise<void>;
  markObservedTaskAccountProxyRouted(key: string): void;
  recordCreatedPullRequest(options: T['createdPullRequest']): void;
  recordSessionDiagnostic(record: T['sessionDiagnostic']): void;
}
