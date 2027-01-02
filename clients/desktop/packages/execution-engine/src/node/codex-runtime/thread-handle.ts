import type { CodexTransportErrorDetail } from '@canopy/execution-engine/agent-failures/codex-transport-failure';
import type { HelperUsage } from '@canopy/execution-engine/lib/helper-usage';
import type { JsonValue } from './generated/serde_json/JsonValue';
import type { TurnStartParams } from './generated/v2/TurnStartParams';
import type { UserInput } from './generated/v2/UserInput';
import type { CodexErrorInfo } from './generated/v2/CodexErrorInfo';
import type { DynamicToolCallParams } from './generated/v2/DynamicToolCallParams';
import type { DynamicToolCallResponse } from './generated/v2/DynamicToolCallResponse';
import type { ToolRequestUserInputResponse } from './generated/v2/ToolRequestUserInputResponse';
import { projectCodexThreadItem } from './thread-item-projection';
import { withCodexUsageLimitReset } from './usage-limit-reset';
import type { ChatInputAdmission } from '@canopy/protocol/remote-control/shell/input-delivery';

export interface CodexRuntimeEvent {
  method: string;
  params: Record<string, unknown>;
}

export const CODEX_AGENT_ACTIVITY_ITEM_TYPES: ReadonlySet<string> = new Set([
  'collabAgentToolCall',
  'collab_agent_tool_call',
  'commandExecution',
  'command_execution',
  'dynamicToolCall',
  'dynamic_tool_call',
  'fileChange',
  'file_change',
  'imageGeneration',
  'image_generation',
  'imageView',
  'image_view',
  'mcpToolCall',
  'mcp_tool_call',
  'subAgentActivity',
  'subagent_activity',
  'sub_agent_activity',
  'webSearch',
  'web_search',
]);

const FALLBACK_TRANSCRIPT_ITEM_TYPES: Record<string, string> = {
  contextCompaction: 'context_compaction',
  enteredReviewMode: 'entered_review_mode',
  exitedReviewMode: 'exited_review_mode',
  hookPrompt: 'hook_prompt',
  imageGeneration: 'image_generation',
  imageView: 'image_view',
  subAgentActivity: 'subagent_activity',
  userMessage: 'user_message',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function projectThreadItem(value: unknown): unknown {
  const projected = projectCodexThreadItem(value);
  if (projected || !isRecord(value) || typeof value.type !== 'string') {
    return projected ?? value;
  }
  return {
    ...value,
    type: FALLBACK_TRANSCRIPT_ITEM_TYPES[value.type] ?? value.type,
  };
}

function codexErrorText(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const { message, additionalDetails } = error;
  if (typeof message !== 'string' || message.length === 0) return undefined;
  const details =
    typeof additionalDetails === 'string' ? additionalDetails.trim() : '';
  return details ? `${message}\n${details}` : message;
}

export function projectCodexRuntimeEvent(
  event: CodexRuntimeEvent,
): Record<string, unknown> {
  if (event.method === 'item/completed') {
    return {
      ...event.params,
      type: 'item.completed',
      item: projectThreadItem(event.params.item),
    };
  }
  if (event.method === 'turn/completed') {
    const turn = isRecord(event.params.turn) ? event.params.turn : undefined;
    if (turn?.status === 'failed') {
      return {
        ...event.params,
        type: 'turn.failed',
        error: turn.error,
      };
    }
    return {
      ...event.params,
      type: 'turn.completed',
    };
  }
  if (event.method === 'thread/tokenUsage/updated') {
    const { tokenUsage, ...params } = event.params;
    return {
      ...params,
      type: 'thread.token_usage.updated',
      usage: projectTokenUsage(tokenUsage),
    };
  }
  if (event.method === 'error') {
    const message = codexErrorText(event.params.error);
    return {
      ...event.params,
      type: 'error',
      ...(message !== undefined && { message }),
    };
  }
  return {
    ...event.params,
    type: event.method.replace(/\//g, '.'),
  };
}

export function projectCodexTurnEvent(
  event: CodexRuntimeEvent,
  usageLimitResetsAt?: number,
): Record<string, unknown> | null {
  const payload = projectCodexRuntimeEvent(event);
  if ('error' in payload)
    payload.error = withCodexUsageLimitReset(payload.error, usageLimitResetsAt);
  if (event.method !== 'error') return payload;
  if (event.params.willRetry === true) return null;
  const { message, ...rest } = payload;
  if (event.params.willRetry !== false || message === undefined) return payload;
  return {
    ...rest,
    type: 'turn.failed',
    error: { ...(isRecord(rest.error) && rest.error), message },
  };
}

function readFiniteNumber(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function projectTokenUsage(tokenUsage: unknown): Record<string, unknown> {
  const usageRecord = isRecord(tokenUsage) ? tokenUsage : undefined;
  const last =
    usageRecord && isRecord(usageRecord.last) ? usageRecord.last : undefined;
  const total =
    usageRecord && isRecord(usageRecord.total) ? usageRecord.total : undefined;
  const usage: Record<string, unknown> = {};
  const contextTokens = readFiniteNumber(last, 'totalTokens');
  if (contextTokens !== undefined) usage.context_tokens = contextTokens;
  const contextWindow = readFiniteNumber(usageRecord, 'modelContextWindow');
  if (contextWindow !== undefined) usage.context_window = contextWindow;
  const inputTokens = readFiniteNumber(last, 'inputTokens');
  if (inputTokens !== undefined) usage.input_tokens = inputTokens;
  const cachedInputTokens = readFiniteNumber(last, 'cachedInputTokens');
  if (cachedInputTokens !== undefined) {
    usage.cached_input_tokens = cachedInputTokens;
  }
  const outputTokens = readFiniteNumber(last, 'outputTokens');
  if (outputTokens !== undefined) usage.output_tokens = outputTokens;
  const reasoningOutputTokens = readFiniteNumber(last, 'reasoningOutputTokens');
  if (reasoningOutputTokens !== undefined) {
    usage.reasoning_output_tokens = reasoningOutputTokens;
  }
  const cumulativeInputTokens = readFiniteNumber(total, 'inputTokens');
  if (cumulativeInputTokens !== undefined) {
    usage.cumulative_input_tokens = cumulativeInputTokens;
  }
  const cumulativeCachedInputTokens = readFiniteNumber(
    total,
    'cachedInputTokens',
  );
  if (cumulativeCachedInputTokens !== undefined) {
    usage.cumulative_cached_input_tokens = cumulativeCachedInputTokens;
  }
  const cumulativeOutputTokens = readFiniteNumber(total, 'outputTokens');
  if (cumulativeOutputTokens !== undefined) {
    usage.cumulative_output_tokens = cumulativeOutputTokens;
  }
  const cumulativeReasoningOutputTokens = readFiniteNumber(
    total,
    'reasoningOutputTokens',
  );
  if (cumulativeReasoningOutputTokens !== undefined) {
    usage.cumulative_reasoning_output_tokens = cumulativeReasoningOutputTokens;
  }
  return usage;
}

export function isForeignThreadTokenUsageEvent(
  event: CodexRuntimeEvent,
  threadId: string,
): boolean {
  return (
    event.method === 'thread/tokenUsage/updated' &&
    event.params.threadId !== threadId
  );
}

export function codexTranscriptEventsHaveAgentActivity(
  events: readonly unknown[],
): boolean {
  return events.some((event) => {
    if (
      !isRecord(event) ||
      (event.type !== 'item.started' && event.type !== 'item.completed')
    ) {
      return false;
    }
    const item = isRecord(event.item) ? event.item : undefined;
    if (!item || typeof item.type !== 'string') {
      return false;
    }
    if (
      item.type === 'agent_message' ||
      item.type === 'agentMessage' ||
      item.type === 'reasoning' ||
      item.type === 'plan'
    ) {
      return typeof item.text === 'string' && item.text.trim().length > 0;
    }
    return CODEX_AGENT_ACTIVITY_ITEM_TYPES.has(item.type);
  });
}

export interface CodexMcpElicitationCall {
  threadId: string;
  turnId?: string;
  serverName: string;
  toolName: string;
  arguments: JsonValue;
  normalizedArguments: string;
  approvalKind: string;
}

export interface CodexMcpToolCallContext {
  id: string;
  threadId: string;
  turnId?: string;
  serverName: string;
  toolName: string;
  arguments: JsonValue;
  normalizedArguments: string;
}

export interface CodexMcpElicitationEvaluation {
  approved: boolean;
  externalMutation: boolean;
}

export interface CodexMcpElicitationPolicy {
  allowExternalMutation: boolean;
  evaluate(
    call: CodexMcpElicitationCall,
    signal?: AbortSignal,
  ): CodexMcpElicitationEvaluation | Promise<CodexMcpElicitationEvaluation>;
}

export function createHeadlessMcpElicitationPolicy(options: {
  allowedServers: readonly string[];
  allowExternalMutation: boolean;
}): CodexMcpElicitationPolicy {
  const allowedServers = new Set(options.allowedServers);
  return {
    allowExternalMutation: options.allowExternalMutation,
    evaluate: (
      call: CodexMcpElicitationCall,
    ): CodexMcpElicitationEvaluation => ({
      approved:
        call.approvalKind === 'mcp_tool_call' &&
        allowedServers.has(call.serverName) &&
        call.toolName.length > 0 &&
        call.normalizedArguments.length > 0,
      externalMutation: true,
    }),
  };
}

export interface CodexRunTurnRequest extends Omit<
  TurnStartParams,
  'threadId' | 'input'
> {
  input: UserInput[];
  signal?: AbortSignal;
  startupTimeoutMs?: number;
  totalTimeoutMs?: number;
  beforeSend?: () => void;
  onSent?: () => void;
  onEvent?: (event: CodexRuntimeEvent) => void | Promise<void>;
  mcpElicitationPolicy?: CodexMcpElicitationPolicy;
  hostToolPolicy?: CodexHostToolPolicy;
  nativeApprovalPolicy?: (
    method: string,
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<Record<string, unknown>>;
  userInputPolicy?: (
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<ToolRequestUserInputResponse>;
}

export function isDynamicToolCallParams(
  value: unknown,
): value is DynamicToolCallParams {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const call: Record<string, unknown> = { ...value };
  return (
    typeof call.threadId === 'string' &&
    typeof call.turnId === 'string' &&
    typeof call.callId === 'string' &&
    (call.namespace === null || typeof call.namespace === 'string') &&
    typeof call.tool === 'string' &&
    'arguments' in call
  );
}

export interface CodexHostToolPolicy {
  readonly allowedTools: readonly {
    readonly namespace: string | null;
    readonly tool: string;
  }[];
  authorize(call: DynamicToolCallParams, signal: AbortSignal): Promise<boolean>;
  execute(
    call: DynamicToolCallParams,
    signal: AbortSignal,
    restartDeadline?: () => void,
  ): Promise<DynamicToolCallResponse>;
  readonly timeoutMs?:
    | number
    | ((call: DynamicToolCallParams) => number | undefined);
  readonly limits?: (tool: string) => CodexHostToolLimits | undefined;
  readonly maxCalls?: number;
  readonly allowsChild?: (call: DynamicToolCallParams) => boolean;
}

export interface CodexHostToolLimits {
  readonly argumentBytes: number;
  readonly argumentValues: number;
  readonly resultBytes: number;
}

export interface CodexTurnOutcome<T = unknown> {
  status: 'completed' | 'interrupted' | 'failed';
  threadId: string;
  turnId?: string;
  finalText: string;
  structured?: T;
  usage: HelperUsage;
  proposedPlanText?: string;
  error?: string;
  errorInfo?: CodexErrorInfo;
  transportFailure?: CodexTransportErrorDetail;
}

export interface CodexChildHost extends Pick<
  CodexRunTurnRequest,
  'nativeApprovalPolicy' | 'mcpElicitationPolicy' | 'userInputPolicy'
> {
  onEventBetweenTurns(event: CodexRuntimeEvent): void;
  onChildrenLeftRunning?(): void;
}

export interface CodexThreadHandle {
  readonly threadId: string;
  readonly capabilitySnapshotId: string;
  runTurn(request: CodexRunTurnRequest): Promise<CodexTurnOutcome>;
  submitSteeringInput(
    text: string,
    attemptId: string,
    expectedTurnId?: string,
  ): Promise<ChatInputAdmission>;
  injectItems(items: JsonValue[]): Promise<void>;
  sample?(request: CodexThreadSampleRequest): Promise<string | null>;
  interrupt(): Promise<void>;
  stopped?(): Promise<void>;
  readChildThread?(threadId: string): Promise<unknown>;
  hostChildren?(
    host: CodexChildHost,
    known?: ReadonlyMap<string, string>,
  ): void;
  takeChildren?(previous: CodexThreadHandle): void;
  interruptChildren?(only?: readonly string[]): Promise<void>;
  childrenAtWork?(): number;
  confirmChildrenAtWork?(): Promise<void>;
  ownsThread?(threadId: string): boolean;
  renewChildren?(parents: ReadonlyMap<string, string>): Promise<void>;
  unsubscribe(): Promise<void>;
  delete(): Promise<void>;
  backgroundWork?(): CodexThreadBackgroundWork | null;
  appServerProcess?(): number | undefined;
  usageLimitResetsAt?(): number | undefined;
  subscribeBackgroundWork?(listener: () => void): () => void;
  reconcileBackgroundWork?(): Promise<boolean>;
  cleanBackgroundWork?(): Promise<boolean>;
  release?(): void;
  canRunNextTurn?(): boolean;
  leaveThread?(): Promise<void>;
  sharesAppServerWith?(other: CodexThreadHandle): boolean;
}

export interface CodexLeftTask {
  readonly taskId: string;
  readonly kind: 'command' | 'agent';
  readonly toolUseId?: string;
}

export interface CodexThreadBackgroundWork {
  readonly liveTaskCount: number;
  readonly tasks?: readonly CodexLeftTask[];
  readonly reconciling: boolean;
  readonly epoch: string;
}

export interface CodexThreadSampleRequest {
  readonly expectedTurnId: string;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
}
