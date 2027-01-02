import {
  CORE_AGENT_PROCESS_PIDS_MAX,
  CoreAgentClaudeProcessRecordSchema,
  WORKER_AGENT_TURN_FAILED_MESSAGE,
  type CoreAgentClaudeProcessRecord,
  WORKER_AGENT_HELPER_CONNECTOR_READ_EVENT_BYTES_MAX,
  WORKER_AGENT_HELPER_CONNECTOR_READ_EVENTS_MAX,
  WORKER_AGENT_HELPER_CONNECTOR_READ_TOTAL_BYTES_MAX,
  WORKER_AGENT_HELPER_CONNECTOR_READ_UNAVAILABLE_STATUSES,
  WorkerAgentHelperConnectorReadParamsSchema,
  type WorkerAgentHelperConnectorReadParams,
  type WorkerAgentHelperConnectorReadUnavailableStatus,
  WorkerAgentSubagentRunParamsSchema,
  WorkerAgentSubagentRunResultSchema,
  WorkerAgentTurnControlResultSchema,
  WorkerAgentTurnControlSchema,
  WorkerAgentTurnEventSchema,
  WorkerAgentTurnRunParamsSchema,
  WorkerAgentTurnRunResultSchema,
  WorkerAgentTurnScopeSchema,
  WorkerAgentTurnSteerParamsSchema,
  WorkerAgentTurnSteerResultSchema,
  type WorkerAgentSubagentRunParams,
  type WorkerAgentSubagentRunResult,
  type WorkerAgentHarness,
  type WorkerAgentTurnControlParams,
  type WorkerAgentTurnControlResult,
  type WorkerAgentTurnEvent,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnRunResult,
  type WorkerAgentTurnScope,
  type WorkerAgentTurnSteerParams,
  type WorkerAgentTurnSteerResult,
} from '@canopy/protocol/canopy-core';
import { isCodexSpeed, type CodexSpeed } from '@canopy/protocol/codex-speed';

export const DAEMON_AGENT_HOST_PROTOCOL = 'canopy.daemon-agent-host.v1';

export const BOT_TOOLS_MISSING =
  "This Bot's tools aren't available in the background service, so your message wasn't sent.";

export const AGENT_START_UNCONFIRMED =
  "The agent didn't confirm that it started, so this message was stopped. If the agent had already begun, some of its changes may be there. Check them, then send your message again.";

export const AGENT_START_MAY_STILL_RUN =
  "The agent didn't confirm that it started, and we couldn't confirm that it has stopped. It may still change files for a few minutes. This message will not be resent automatically. Check your files before you send it again.";

export const DAEMON_AGENT_HOST_LOST_MESSAGE =
  'The agent host ended before the chat turn finished.';

export const DAEMON_AGENT_HOST_OUT_OF_ORDER_MESSAGE =
  'The agent host answered the chat turn out of order.';

const HOST_OWN_FAILURES: ReadonlySet<string> = new Set([
  DAEMON_AGENT_HOST_LOST_MESSAGE,
  DAEMON_AGENT_HOST_OUT_OF_ORDER_MESSAGE,
  WORKER_AGENT_TURN_FAILED_MESSAGE,
]);

export function turnStartFailureShown(failure: string): string {
  return HOST_OWN_FAILURES.has(failure) ? AGENT_START_UNCONFIRMED : failure;
}

export const CLOUD_REVIEW_REFUSAL =
  'The background service cannot start a cloud review with its own login.';
export const LOCAL_INFORMATION_REFUSAL =
  'The background service cannot run this command. It would send information from this computer, such as agent sessions, to the model using the service’s login.';
export const SUBAGENT_REFUSAL =
  'The background service cannot start subagents with its own login.';

export function fixedSteerRefusalReason(
  refusal: { readonly code: string; readonly summary: string },
  reason?: string,
  fallback?: 'ordinary',
): string {
  if (
    refusal.code === 'steering-unavailable' &&
    fallback === undefined &&
    (reason === CLOUD_REVIEW_REFUSAL ||
      reason === LOCAL_INFORMATION_REFUSAL ||
      reason === SUBAGENT_REFUSAL)
  )
    return reason;
  return refusal.summary;
}

export interface DaemonAgentHostReapRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'reap';
  readonly cliProcesses: readonly CoreAgentClaudeProcessRecord[];
  readonly appServers: {
    readonly pids: readonly number[];
    readonly recordedAtMs: number | null;
  };
}

export type DaemonAgentHostRequest = DaemonAgentHostReapRequest;

export interface DaemonAgentHostServeRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'serve';
}

export interface DaemonAgentTurnSession {
  readonly providerSessionId: string | null;
}

export interface DaemonAgentHostTurnRunRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.run';
  readonly turnRunId: string;
  readonly params: WorkerAgentTurnRunParams;
  readonly session: DaemonAgentTurnSession;
  readonly attempt?: DaemonAgentTurnAttempt;
  readonly confirmsConsume?: true;
}

export interface DaemonAgentTurnAttempt {
  readonly attemptRef: string;
  readonly generation: number;
}

export interface DaemonAgentHostTurnConsumeRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.consume';
  readonly turnRunId: string;
  readonly generation: number;
}

export interface DaemonAgentHostTurnRevokeRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.revoke';
  readonly turnRunId: string;
}

export function canServeLegacyDaemonTurn(
  params: WorkerAgentTurnRunParams,
  resolveHarness: (model: string) => WorkerAgentHarness | undefined,
): boolean {
  const { launch, providerId, model } = params;
  if (!launch || providerId === 'claude') return false;

  const effective = model === null ? undefined : resolveHarness(model);
  const harness =
    launch.executionHarness ??
    effective ??
    (providerId === 'codex' ? 'codex' : undefined);
  if (!harness || harness === 'claude') return false;
  if (
    providerId !== harness &&
    !(providerId === 'ollama' && harness === 'codex')
  )
    return false;
  const leased =
    launch.routing !== undefined &&
    launch.routing.route !== 'native_subscription' &&
    launch.executionHarness === providerId &&
    (effective === undefined || providerId === 'opencode');
  if (model !== null && effective !== harness && !leased) return false;
  const selected = launch.model.selectedModelId;
  return (
    selected === null ||
    selected === model ||
    resolveHarness(selected) === harness
  );
}

export interface DaemonAgentHostTurnCancelRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.cancel';
  readonly turnRunId: string;
  readonly whenStopped?: true;
}

export interface DaemonAgentHostTurnControlRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.control';
  readonly turnRunId: string;
  readonly requestId: string;
  readonly control: WorkerAgentTurnControlParams['control'];
}

export interface DaemonAgentHostTurnSteerRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.steer';
  readonly turnRunId: string;
  readonly requestId: string;
  readonly steer: Omit<WorkerAgentTurnSteerParams, 'turnRunId'>;
}

export const DAEMON_AGENT_HOST_CONTROL_ERRORS = [
  'run_not_found',
  'unavailable',
  'invalid_answers',
  'generation_stale',
] as const;

const SteerSchema = WorkerAgentTurnSteerParamsSchema.omit({ turnRunId: true });

export interface DaemonAgentHostSubagentRunRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'subagent.run';
  readonly subagentRunId: string;
  readonly params: WorkerAgentSubagentRunParams;
}

export interface DaemonAgentHostSubagentCancelRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'subagent.cancel';
  readonly subagentRunId: string;
}

export const PLUGIN_CAPABLE_SESSION_MAX_PLUGINS = 64;

export const DAEMON_AGENT_HELPER_MAX_ENTRIES = 64;
export const DAEMON_AGENT_HELPER_MAX_ENV_VALUE = 4_096;
const DAEMON_AGENT_HELPER_MAX_CODEX_CONFIG = 65_536;
export const DAEMON_AGENT_HELPER_MAX_PROMPT = 1_048_576;

export interface DaemonAgentHelperInput {
  readonly provider: 'claude' | 'ollama' | 'codex';
  readonly model: string;
  readonly cwd: string;
  readonly systemPrompt: string;
  readonly userMessage: string;
  readonly schema: Record<string, unknown>;
  readonly maxTurns: number;
  readonly localMemoryEnabled: boolean;
  readonly thinkingLevel?: string;
  readonly workspaceId?: string;
  readonly envOverride?: Readonly<Record<string, string>>;
  readonly serviceLogin?: true;
  readonly codexConfig?: Readonly<Record<string, unknown>>;
  readonly freshSession?: true;
  readonly codexSpeed?: 'standard' | 'fast';
  readonly retryMalformedOutput?: true;
  readonly connectorRead?: WorkerAgentHelperConnectorReadParams;
}

export interface DaemonAgentHostHelperRunRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'helper.run';
  readonly helperRunId: string;
  readonly helper: DaemonAgentHelperInput;
}

export interface DaemonAgentHostHelperCancelRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'helper.cancel';
  readonly helperRunId: string;
}

export interface DaemonAgentCodexThreadFork {
  readonly scope: WorkerAgentTurnScope;
  readonly sourceThreadId: string;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly speed: CodexSpeed;
  readonly multiAgentEnabled?: boolean;
  readonly maxConcurrentSubagents?: number | null;
}

export interface DaemonAgentHostCodexThreadForkRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'codexThread.fork';
  readonly forkId: string;
  readonly fork: DaemonAgentCodexThreadFork;
}

export type DaemonAgentCodexThreadForkResult =
  | { readonly status: 'completed'; readonly threadId: string }
  | { readonly status: 'failed'; readonly errorName?: string };

export type DaemonAgentHelperUsage = Readonly<
  Partial<
    Record<
      | 'inputTokens'
      | 'outputTokens'
      | 'cacheReadInputTokens'
      | 'cacheCreationInputTokens'
      | 'reasoningOutputTokens'
      | 'totalCostUsd'
      | 'messageCount'
      | 'assistantMessageCount',
      number
    >
  >
>;

export const DAEMON_AGENT_HELPER_USAGE_KEYS = [
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'reasoningOutputTokens',
  'totalCostUsd',
  'messageCount',
  'assistantMessageCount',
] as const;

export const DAEMON_AGENT_HELPER_FAILURE_REASONS = [
  'provider_failed',
  'provider_usage_limit',
  'no_runner',
  'connector_read_unavailable',
  'connector_read_events_overflow',
] as const;

export type DaemonAgentHelperResult =
  | {
      readonly status: 'completed';
      readonly candidates: readonly unknown[];
      readonly usage: DaemonAgentHelperUsage;
      readonly events?: readonly unknown[];
    }
  | {
      readonly status: 'failed';
      readonly reason:
        | 'provider_failed'
        | 'provider_usage_limit'
        | 'no_runner'
        | 'connector_read_events_overflow';
      readonly usage: DaemonAgentHelperUsage;
      readonly events?: readonly unknown[];
    }
  | {
      readonly status: 'failed';
      readonly reason: 'connector_read_unavailable';
      readonly unavailableStatus: WorkerAgentHelperConnectorReadUnavailableStatus;
      readonly usage: DaemonAgentHelperUsage;
      readonly events?: readonly unknown[];
    }
  | {
      readonly status: 'cancelled';
      readonly usage: DaemonAgentHelperUsage;
      readonly events?: readonly unknown[];
    };

export const DAEMON_AGENT_PARENT_TOOLS_MAX = 16;
export const DAEMON_AGENT_PARENT_TOOL_SPEC_MAX_BYTES = 65_536;
export const DAEMON_AGENT_PARENT_GUIDANCE_MAX = 16_384;
export const DAEMON_AGENT_PARENT_TOOL_ARGUMENTS_MAX_BYTES = 262_144;
export const DAEMON_AGENT_PARENT_TOOL_RESULT_MAX_BYTES = 1_048_576;

export interface DaemonAgentParentTool {
  readonly type: 'function';
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly deferLoading: false;
}

export interface DaemonAgentParentToolCall {
  readonly threadId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly namespace: string | null;
  readonly tool: string;
  readonly arguments: unknown;
}

export interface DaemonAgentParentToolResponse {
  readonly contentItems: readonly {
    readonly type: 'inputText';
    readonly text: string;
  }[];
  readonly success: boolean;
}

export interface DaemonAgentHostTurnToolsReply {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.tools';
  readonly turnRunId: string;
  readonly requestId: string;
  readonly tools: readonly DaemonAgentParentTool[] | null;
  readonly guidance: string | null;
}

export interface DaemonAgentHostTurnToolResult {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.tool.result';
  readonly turnRunId: string;
  readonly requestId: string;
  readonly response: DaemonAgentParentToolResponse;
}

export const DAEMON_AGENT_HOST_REFUSAL_REASONS = ['not_a_reply'] as const;

export type DaemonAgentHostRefusalReason =
  (typeof DAEMON_AGENT_HOST_REFUSAL_REASONS)[number];

export interface DaemonAgentHostRefusal {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'refused';
  readonly reason: DaemonAgentHostRefusalReason;
}

export type DaemonAgentHostServingMessage =
  | DaemonAgentHostTurnRunRequest
  | DaemonAgentHostTurnCancelRequest
  | DaemonAgentHostTurnControlRequest
  | DaemonAgentHostTurnSteerRequest
  | DaemonAgentHostTurnConsumeRequest
  | DaemonAgentHostTurnRevokeRequest
  | DaemonAgentHostSubagentRunRequest
  | DaemonAgentHostSubagentCancelRequest
  | DaemonAgentHostHelperRunRequest
  | DaemonAgentHostHelperCancelRequest
  | DaemonAgentHostCodexThreadForkRequest
  | DaemonAgentHostTurnToolsReply
  | DaemonAgentHostTurnToolResult
  | DaemonAgentHostRefusal;

export const DAEMON_AGENT_HOST_FAILURE_REASONS = [
  'invalid_request',
  'reap_failed',
] as const;

export type DaemonAgentHostReply =
  | {
      readonly kind: 'reaped';
      readonly cliProcesses: number;
      readonly appServers: number;
    }
  | {
      readonly kind: 'failed';
      readonly reason: (typeof DAEMON_AGENT_HOST_FAILURE_REASONS)[number];
    };

export type DaemonAgentHostServingReply =
  | { readonly kind: 'serving' }
  | { readonly kind: 'turn.ready'; readonly turnRunId: string }
  | { readonly kind: 'turn.starting'; readonly turnRunId: string }
  | {
      readonly kind: 'turn.revoked';
      readonly turnRunId: string;
      readonly consumed: boolean;
    }
  | {
      readonly kind: 'turn.consume.refused';
      readonly turnRunId: string;
      readonly reason: 'generation_mismatch';
    }
  | {
      readonly kind: 'turn.event';
      readonly turnRunId: string;
      readonly event: WorkerAgentTurnEvent;
    }
  | {
      readonly kind: 'turn.result';
      readonly turnRunId: string;
      readonly result: WorkerAgentTurnRunResult;
    }
  | {
      readonly kind: 'turn.control.result';
      readonly turnRunId: string;
      readonly requestId: string;
      readonly result: WorkerAgentTurnControlResult;
    }
  | {
      readonly kind: 'turn.control.result' | 'turn.steer.result';
      readonly turnRunId: string;
      readonly requestId: string;
      readonly error: (typeof DAEMON_AGENT_HOST_CONTROL_ERRORS)[number];
    }
  | {
      readonly kind: 'turn.steer.result';
      readonly turnRunId: string;
      readonly requestId: string;
      readonly result: WorkerAgentTurnSteerResult;
    }
  | {
      readonly kind: 'subagent.result';
      readonly subagentRunId: string;
      readonly result: WorkerAgentSubagentRunResult;
    }
  | {
      readonly kind: 'helper.result';
      readonly helperRunId: string;
      readonly result: DaemonAgentHelperResult;
    }
  | {
      readonly kind: 'codexThread.fork.result';
      readonly forkId: string;
      readonly result: DaemonAgentCodexThreadForkResult;
    }
  | {
      readonly kind: 'turn.tools.open';
      readonly turnRunId: string;
      readonly requestId: string;
    }
  | {
      readonly kind: 'turn.tool.call';
      readonly turnRunId: string;
      readonly requestId: string;
      readonly call: DaemonAgentParentToolCall;
    }
  | {
      readonly kind: 'turn.tool.ack';
      readonly turnRunId: string;
      readonly call: Pick<
        DaemonAgentParentToolCall,
        'threadId' | 'turnId' | 'callId'
      >;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function asJson(value: unknown): unknown {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

function isBoundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

function fitsBytes(value: unknown, max: number): boolean {
  try {
    const text = JSON.stringify(value);
    return text !== undefined && Buffer.byteLength(text) <= max;
  } catch {
    return false;
  }
}

function parseParentToolCall(value: unknown): DaemonAgentParentToolCall | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'threadId',
      'turnId',
      'callId',
      'namespace',
      'tool',
      'arguments',
    ]) ||
    !isId(value.threadId) ||
    !isId(value.turnId) ||
    !isId(value.callId) ||
    !(value.namespace === null || isId(value.namespace)) ||
    !isId(value.tool) ||
    !('arguments' in value) ||
    !fitsBytes(value.arguments, DAEMON_AGENT_PARENT_TOOL_ARGUMENTS_MAX_BYTES)
  )
    return null;
  return {
    threadId: value.threadId,
    turnId: value.turnId,
    callId: value.callId,
    namespace: value.namespace,
    tool: value.tool,
    arguments: asJson(value.arguments) ?? null,
  };
}

function parseParentTools(
  value: unknown,
): readonly DaemonAgentParentTool[] | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > DAEMON_AGENT_PARENT_TOOLS_MAX)
    return undefined;
  const tools: DaemonAgentParentTool[] = [];
  for (const tool of value) {
    if (
      !isRecord(tool) ||
      !hasOnlyKeys(tool, [
        'type',
        'name',
        'description',
        'inputSchema',
        'deferLoading',
      ]) ||
      tool.type !== 'function' ||
      !isId(tool.name) ||
      typeof tool.description !== 'string' ||
      !isRecord(tool.inputSchema) ||
      tool.deferLoading !== false ||
      !fitsBytes(tool, DAEMON_AGENT_PARENT_TOOL_SPEC_MAX_BYTES)
    )
      return undefined;
    tools.push({
      type: 'function',
      name: tool.name,
      description: tool.description,
      inputSchema: asJson(tool.inputSchema),
      deferLoading: false,
    });
  }
  return tools;
}

function parseParentToolResponse(
  value: unknown,
): DaemonAgentParentToolResponse | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['contentItems', 'success']) ||
    typeof value.success !== 'boolean' ||
    !Array.isArray(value.contentItems) ||
    !fitsBytes(value, DAEMON_AGENT_PARENT_TOOL_RESULT_MAX_BYTES)
  )
    return null;
  const contentItems: { type: 'inputText'; text: string }[] = [];
  for (const item of value.contentItems) {
    if (
      !isRecord(item) ||
      !hasOnlyKeys(item, ['type', 'text']) ||
      item.type !== 'inputText' ||
      typeof item.text !== 'string'
    )
      return null;
    contentItems.push({ type: 'inputText', text: item.text });
  }
  return { contentItems, success: value.success };
}

function parseEnvOverride(
  value: unknown,
): Readonly<Record<string, string>> | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > DAEMON_AGENT_HELPER_MAX_ENTRIES) return null;
  const env: Record<string, string> = {};
  for (const [key, entry] of entries) {
    if (
      key.length === 0 ||
      key.length > 256 ||
      !isBoundedText(entry, DAEMON_AGENT_HELPER_MAX_ENV_VALUE)
    )
      return null;
    env[key] = entry;
  }
  return env;
}

function parseCodexConfig(
  value: unknown,
): Readonly<Record<string, unknown>> | null {
  const json = asJson(value);
  if (!isRecord(json) || !isRecord(value)) return null;
  const keys = Object.keys(json);
  if (
    keys.length !== Object.keys(value).length ||
    keys.length > DAEMON_AGENT_HELPER_MAX_ENTRIES ||
    keys.some((key) => key.length === 0 || key.length > 128) ||
    JSON.stringify(json).length > DAEMON_AGENT_HELPER_MAX_CODEX_CONFIG
  )
    return null;
  return json;
}

const HELPER_INPUT_KEYS = [
  'provider',
  'model',
  'cwd',
  'systemPrompt',
  'userMessage',
  'schema',
  'maxTurns',
  'localMemoryEnabled',
  'thinkingLevel',
  'workspaceId',
  'envOverride',
  'serviceLogin',
  'codexConfig',
  'freshSession',
  'codexSpeed',
  'retryMalformedOutput',
  'connectorRead',
] as const;

function parseHelperConnectorRead(
  value: unknown,
): WorkerAgentHelperConnectorReadParams | null {
  const parsed = WorkerAgentHelperConnectorReadParamsSchema.safeParse(
    asJson(value),
  );
  return parsed.success ? parsed.data : null;
}

function parseHelperEvents(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value)) return null;
  if (value.length > WORKER_AGENT_HELPER_CONNECTOR_READ_EVENTS_MAX) return null;
  const out: unknown[] = [];
  let totalBytes = 0;
  for (const event of value) {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(event);
    } catch {
      return null;
    }
    if (serialized === undefined) return null;
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > WORKER_AGENT_HELPER_CONNECTOR_READ_EVENT_BYTES_MAX) return null;
    totalBytes += bytes;
    if (totalBytes > WORKER_AGENT_HELPER_CONNECTOR_READ_TOTAL_BYTES_MAX)
      return null;
    out.push(event);
  }
  return out;
}

function parseHelperInput(value: unknown): DaemonAgentHelperInput | null {
  if (!isRecord(value) || !hasOnlyKeys(value, HELPER_INPUT_KEYS)) return null;
  const schema = asJson(value.schema);
  const env =
    value.envOverride === undefined
      ? undefined
      : parseEnvOverride(value.envOverride);
  const codexConfig =
    value.codexConfig === undefined
      ? undefined
      : parseCodexConfig(value.codexConfig);
  const codexSpeed =
    value.codexSpeed === 'standard' || value.codexSpeed === 'fast'
      ? value.codexSpeed
      : undefined;
  const connectorRead =
    value.connectorRead === undefined
      ? undefined
      : parseHelperConnectorRead(value.connectorRead);
  if (
    (value.provider !== 'claude' &&
      value.provider !== 'ollama' &&
      value.provider !== 'codex') ||
    (codexConfig !== undefined && value.provider !== 'codex') ||
    codexConfig === null ||
    connectorRead === null ||
    (connectorRead !== undefined &&
      (value.provider !== 'claude' || env !== undefined)) ||
    !isId(value.model) ||
    !isBoundedText(value.cwd, 4_096) ||
    value.cwd.length === 0 ||
    !isBoundedText(value.systemPrompt, DAEMON_AGENT_HELPER_MAX_PROMPT) ||
    !isBoundedText(value.userMessage, DAEMON_AGENT_HELPER_MAX_PROMPT) ||
    !isRecord(schema) ||
    !isCount(value.maxTurns) ||
    value.maxTurns === 0 ||
    value.maxTurns > 100 ||
    typeof value.localMemoryEnabled !== 'boolean' ||
    !(
      value.thinkingLevel === undefined ||
      isBoundedText(value.thinkingLevel, 64)
    ) ||
    !(value.workspaceId === undefined || isId(value.workspaceId)) ||
    env === null ||
    !(
      value.serviceLogin === undefined ||
      (value.serviceLogin === true &&
        value.provider === 'claude' &&
        env === undefined)
    ) ||
    !(
      value.freshSession === undefined ||
      (value.freshSession === true && value.provider !== 'codex')
    ) ||
    !(
      value.codexSpeed === undefined ||
      (codexSpeed !== undefined && value.provider === 'codex')
    ) ||
    !(
      value.retryMalformedOutput === undefined ||
      (value.retryMalformedOutput === true && value.provider === 'codex')
    )
  )
    return null;
  return {
    provider: value.provider,
    model: value.model,
    cwd: value.cwd,
    systemPrompt: value.systemPrompt,
    userMessage: value.userMessage,
    schema,
    maxTurns: value.maxTurns,
    localMemoryEnabled: value.localMemoryEnabled,
    ...(value.thinkingLevel !== undefined && {
      thinkingLevel: value.thinkingLevel,
    }),
    ...(value.workspaceId !== undefined && { workspaceId: value.workspaceId }),
    ...(env !== undefined && { envOverride: env }),
    ...(value.serviceLogin === true && { serviceLogin: true }),
    ...(codexConfig !== undefined && { codexConfig }),
    ...(value.freshSession === true && { freshSession: true }),
    ...(codexSpeed !== undefined && { codexSpeed }),
    ...(value.retryMalformedOutput === true && {
      retryMalformedOutput: true,
    }),
    ...(connectorRead !== undefined && { connectorRead }),
  };
}

export function readDaemonAgentHelperUsage(
  value: unknown,
): DaemonAgentHelperUsage {
  if (!isRecord(value)) return {};
  const usage: Partial<
    Record<(typeof DAEMON_AGENT_HELPER_USAGE_KEYS)[number], number>
  > = {};
  for (const key of DAEMON_AGENT_HELPER_USAGE_KEYS) {
    const entry = value[key];
    if (typeof entry === 'number' && Number.isFinite(entry) && entry >= 0)
      usage[key] = entry;
  }
  return usage;
}

function parseCodexThreadFork(
  value: unknown,
): DaemonAgentCodexThreadFork | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'scope',
      'sourceThreadId',
      'cwd',
      'environment',
      'speed',
      'multiAgentEnabled',
      'maxConcurrentSubagents',
    ])
  )
    return null;
  const { sourceThreadId, cwd, environment, speed } = value;
  const { multiAgentEnabled, maxConcurrentSubagents } = value;
  const scope = WorkerAgentTurnScopeSchema.safeParse(value.scope);
  if (
    !scope.success ||
    !isId(sourceThreadId) ||
    typeof cwd !== 'string' ||
    cwd.length === 0 ||
    !isRecord(environment) ||
    !isCodexSpeed(speed) ||
    (multiAgentEnabled !== undefined &&
      typeof multiAgentEnabled !== 'boolean') ||
    (maxConcurrentSubagents !== undefined &&
      maxConcurrentSubagents !== null &&
      !isCount(maxConcurrentSubagents))
  )
    return null;
  const variables: Record<string, string> = {};
  for (const [name, text] of Object.entries(environment)) {
    if (typeof text !== 'string') return null;
    variables[name] = text;
  }
  return {
    scope: scope.data,
    sourceThreadId,
    cwd,
    environment: variables,
    speed,
    ...(multiAgentEnabled !== undefined && { multiAgentEnabled }),
    ...(maxConcurrentSubagents !== undefined && { maxConcurrentSubagents }),
  };
}

function parseCodexThreadForkResult(
  value: unknown,
): DaemonAgentCodexThreadForkResult | null {
  if (!isRecord(value)) return null;
  if (value.status === 'completed')
    return hasOnlyKeys(value, ['status', 'threadId']) && isId(value.threadId)
      ? { status: 'completed', threadId: value.threadId }
      : null;
  if (
    value.status !== 'failed' ||
    !hasOnlyKeys(value, ['status', 'errorName']) ||
    !(value.errorName === undefined || isId(value.errorName))
  )
    return null;
  return {
    status: 'failed',
    ...(value.errorName !== undefined && { errorName: value.errorName }),
  };
}

function parseHelperResult(value: unknown): DaemonAgentHelperResult | null {
  const json = asJson(value);
  if (!isRecord(json)) return null;
  if (
    json.usage !== undefined &&
    (!isRecord(json.usage) ||
      !hasOnlyKeys(json.usage, DAEMON_AGENT_HELPER_USAGE_KEYS))
  )
    return null;
  const usage = readDaemonAgentHelperUsage(json.usage);
  const events =
    json.events === undefined ? undefined : parseHelperEvents(json.events);
  if (events === null) return null;
  if (json.status === 'completed')
    return hasOnlyKeys(json, ['status', 'candidates', 'usage', 'events']) &&
      Array.isArray(json.candidates) &&
      json.candidates.length <= 4
      ? {
          status: 'completed',
          candidates: json.candidates,
          usage,
          ...(events !== undefined && { events }),
        }
      : null;
  if (json.status === 'cancelled')
    return hasOnlyKeys(json, ['status', 'usage', 'events'])
      ? {
          status: 'cancelled',
          usage,
          ...(events !== undefined && { events }),
        }
      : null;
  if (json.status !== 'failed') return null;
  if (json.reason === 'connector_read_unavailable') {
    if (
      !hasOnlyKeys(json, [
        'status',
        'reason',
        'unavailableStatus',
        'usage',
        'events',
      ])
    )
      return null;
    const unavailableStatus =
      WORKER_AGENT_HELPER_CONNECTOR_READ_UNAVAILABLE_STATUSES.find(
        (entry) => entry === json.unavailableStatus,
      );
    return unavailableStatus
      ? {
          status: 'failed',
          reason: 'connector_read_unavailable',
          unavailableStatus,
          usage,
          ...(events !== undefined && { events }),
        }
      : null;
  }
  if (
    !hasOnlyKeys(json, ['status', 'reason', 'usage', 'events']) ||
    (json.reason !== 'provider_failed' &&
      json.reason !== 'provider_usage_limit' &&
      json.reason !== 'no_runner' &&
      json.reason !== 'connector_read_events_overflow')
  )
    return null;
  return {
    status: 'failed',
    reason: json.reason,
    usage,
    ...(events !== undefined && { events }),
  };
}

export function isDaemonAgentHostRequest(
  value: unknown,
): value is DaemonAgentHostRequest {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['protocol', 'kind', 'cliProcesses', 'appServers']) &&
    value.protocol === DAEMON_AGENT_HOST_PROTOCOL &&
    value.kind === 'reap' &&
    Array.isArray(value.cliProcesses) &&
    value.cliProcesses.length <= CORE_AGENT_PROCESS_PIDS_MAX &&
    value.cliProcesses.every(
      (record) => CoreAgentClaudeProcessRecordSchema.safeParse(record).success,
    ) &&
    isRecord(value.appServers) &&
    hasOnlyKeys(value.appServers, ['pids', 'recordedAtMs']) &&
    Array.isArray(value.appServers.pids) &&
    value.appServers.pids.length <= CORE_AGENT_PROCESS_PIDS_MAX &&
    value.appServers.pids.every(
      (pid) => typeof pid === 'number' && Number.isInteger(pid) && pid > 0,
    ) &&
    (value.appServers.recordedAtMs === null ||
      (typeof value.appServers.recordedAtMs === 'number' &&
        Number.isFinite(value.appServers.recordedAtMs)))
  );
}

export function isDaemonAgentHostServeRequest(
  value: unknown,
): value is DaemonAgentHostServeRequest {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['protocol', 'kind']) &&
    value.protocol === DAEMON_AGENT_HOST_PROTOCOL &&
    value.kind === 'serve'
  );
}

export function parseDaemonAgentHostServingMessage(
  value: unknown,
): DaemonAgentHostServingMessage | null {
  if (!isRecord(value) || value.protocol !== DAEMON_AGENT_HOST_PROTOCOL)
    return null;
  if (value.kind === 'turn.cancel' && value.whenStopped !== undefined)
    return hasOnlyKeys(value, [
      'protocol',
      'kind',
      'turnRunId',
      'whenStopped',
    ]) &&
      isId(value.turnRunId) &&
      value.whenStopped === true
      ? {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.cancel',
          turnRunId: value.turnRunId,
          whenStopped: true,
        }
      : null;
  if (value.kind === 'turn.cancel' || value.kind === 'turn.revoke')
    return hasOnlyKeys(value, ['protocol', 'kind', 'turnRunId']) &&
      isId(value.turnRunId)
      ? {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: value.kind,
          turnRunId: value.turnRunId,
        }
      : null;
  if (value.kind === 'turn.control') {
    const control = WorkerAgentTurnControlSchema.safeParse(
      asJson(value.control),
    );
    return hasOnlyKeys(value, [
      'protocol',
      'kind',
      'turnRunId',
      'requestId',
      'control',
    ]) &&
      isId(value.turnRunId) &&
      isId(value.requestId) &&
      control.success
      ? {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.control',
          turnRunId: value.turnRunId,
          requestId: value.requestId,
          control: control.data,
        }
      : null;
  }
  if (value.kind === 'turn.steer') {
    const steer = SteerSchema.safeParse(asJson(value.steer));
    return hasOnlyKeys(value, [
      'protocol',
      'kind',
      'turnRunId',
      'requestId',
      'steer',
    ]) &&
      isId(value.turnRunId) &&
      isId(value.requestId) &&
      steer.success
      ? {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.steer',
          turnRunId: value.turnRunId,
          requestId: value.requestId,
          steer: steer.data,
        }
      : null;
  }
  if (value.kind === 'turn.consume')
    return hasOnlyKeys(value, [
      'protocol',
      'kind',
      'turnRunId',
      'generation',
    ]) &&
      isId(value.turnRunId) &&
      isCount(value.generation)
      ? {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.consume',
          turnRunId: value.turnRunId,
          generation: value.generation,
        }
      : null;
  if (value.kind === 'refused')
    return hasOnlyKeys(value, ['protocol', 'kind', 'reason']) &&
      DAEMON_AGENT_HOST_REFUSAL_REASONS.some(
        (reason) => reason === value.reason,
      )
      ? {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'refused',
          reason: 'not_a_reply',
        }
      : null;
  if (value.kind === 'subagent.cancel')
    return hasOnlyKeys(value, ['protocol', 'kind', 'subagentRunId']) &&
      isId(value.subagentRunId)
      ? {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'subagent.cancel',
          subagentRunId: value.subagentRunId,
        }
      : null;
  if (value.kind === 'helper.cancel')
    return hasOnlyKeys(value, ['protocol', 'kind', 'helperRunId']) &&
      isId(value.helperRunId)
      ? {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'helper.cancel',
          helperRunId: value.helperRunId,
        }
      : null;
  if (value.kind === 'turn.tools') {
    if (
      !hasOnlyKeys(value, [
        'protocol',
        'kind',
        'turnRunId',
        'requestId',
        'tools',
        'guidance',
      ]) ||
      !isId(value.turnRunId) ||
      !isId(value.requestId) ||
      !(
        value.guidance === null ||
        isBoundedText(value.guidance, DAEMON_AGENT_PARENT_GUIDANCE_MAX)
      )
    )
      return null;
    const tools = parseParentTools(value.tools);
    return tools === undefined
      ? null
      : {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.tools',
          turnRunId: value.turnRunId,
          requestId: value.requestId,
          tools,
          guidance: tools === null ? null : value.guidance,
        };
  }
  if (value.kind === 'turn.tool.result') {
    if (
      !hasOnlyKeys(value, [
        'protocol',
        'kind',
        'turnRunId',
        'requestId',
        'response',
      ]) ||
      !isId(value.turnRunId) ||
      !isId(value.requestId)
    )
      return null;
    const response = parseParentToolResponse(value.response);
    return response
      ? {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'turn.tool.result',
          turnRunId: value.turnRunId,
          requestId: value.requestId,
          response,
        }
      : null;
  }
  if (value.kind === 'codexThread.fork') {
    if (
      !hasOnlyKeys(value, ['protocol', 'kind', 'forkId', 'fork']) ||
      !isId(value.forkId)
    )
      return null;
    const fork = parseCodexThreadFork(value.fork);
    return fork
      ? {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'codexThread.fork',
          forkId: value.forkId,
          fork,
        }
      : null;
  }
  if (value.kind === 'helper.run') {
    if (
      !hasOnlyKeys(value, ['protocol', 'kind', 'helperRunId', 'helper']) ||
      !isId(value.helperRunId)
    )
      return null;
    const helper = parseHelperInput(value.helper);
    return helper
      ? {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'helper.run',
          helperRunId: value.helperRunId,
          helper,
        }
      : null;
  }
  if (value.kind === 'subagent.run') {
    if (!hasOnlyKeys(value, ['protocol', 'kind', 'subagentRunId', 'params']))
      return null;
    const subagent = WorkerAgentSubagentRunParamsSchema.safeParse(value.params);
    return subagent.success &&
      subagent.data.launch &&
      subagent.data.subagentRunId === value.subagentRunId
      ? {
          protocol: DAEMON_AGENT_HOST_PROTOCOL,
          kind: 'subagent.run',
          subagentRunId: subagent.data.subagentRunId,
          params: subagent.data,
        }
      : null;
  }
  if (
    value.kind !== 'turn.run' ||
    !hasOnlyKeys(value, [
      'protocol',
      'kind',
      'turnRunId',
      'params',
      'session',
      'attempt',
      'confirmsConsume',
    ])
  )
    return null;
  const params = WorkerAgentTurnRunParamsSchema.safeParse(value.params);
  const session = value.session;
  const attempt = isRecord(value.attempt) ? value.attempt : undefined;
  if (
    !(
      value.attempt === undefined ||
      (attempt &&
        hasOnlyKeys(attempt, ['attemptRef', 'generation']) &&
        isId(attempt.attemptRef) &&
        isCount(attempt.generation))
    ) ||
    !(value.confirmsConsume === undefined || value.confirmsConsume === true) ||
    !params.success ||
    !params.data.launch ||
    params.data.turnRunId !== value.turnRunId ||
    !isRecord(session) ||
    !hasOnlyKeys(session, ['providerSessionId']) ||
    !(session.providerSessionId === null || isId(session.providerSessionId))
  )
    return null;
  return {
    protocol: DAEMON_AGENT_HOST_PROTOCOL,
    kind: 'turn.run',
    turnRunId: params.data.turnRunId,
    params: params.data,
    session: { providerSessionId: session.providerSessionId },
    ...(attempt && {
      attempt: {
        attemptRef: String(attempt.attemptRef),
        generation: Number(attempt.generation),
      },
    }),
    ...(value.confirmsConsume === true && { confirmsConsume: true }),
  };
}

export function isDaemonAgentHostReply(
  value: unknown,
): value is DaemonAgentHostReply {
  if (!isRecord(value)) return false;
  if (value.kind === 'reaped')
    return (
      hasOnlyKeys(value, ['kind', 'cliProcesses', 'appServers']) &&
      isCount(value.cliProcesses) &&
      isCount(value.appServers)
    );
  return (
    value.kind === 'failed' &&
    hasOnlyKeys(value, ['kind', 'reason']) &&
    DAEMON_AGENT_HOST_FAILURE_REASONS.some((reason) => reason === value.reason)
  );
}

export function parseDaemonAgentHostServingReply(
  value: unknown,
): DaemonAgentHostServingReply | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'serving')
    return hasOnlyKeys(value, ['kind']) ? { kind: 'serving' } : null;
  if (value.kind === 'subagent.result') {
    if (
      !hasOnlyKeys(value, ['kind', 'subagentRunId', 'result']) ||
      !isId(value.subagentRunId)
    )
      return null;
    const subagentRunId = value.subagentRunId;
    const result = WorkerAgentSubagentRunResultSchema.safeParse(
      asJson(value.result),
    );
    return result.success && result.data.subagentRunId === subagentRunId
      ? { kind: 'subagent.result', subagentRunId, result: result.data }
      : null;
  }
  if (value.kind === 'codexThread.fork.result') {
    if (
      !hasOnlyKeys(value, ['kind', 'forkId', 'result']) ||
      !isId(value.forkId)
    )
      return null;
    const result = parseCodexThreadForkResult(value.result);
    return result
      ? { kind: 'codexThread.fork.result', forkId: value.forkId, result }
      : null;
  }
  if (value.kind === 'helper.result') {
    if (
      !hasOnlyKeys(value, ['kind', 'helperRunId', 'result']) ||
      !isId(value.helperRunId)
    )
      return null;
    const result = parseHelperResult(value.result);
    return result
      ? { kind: 'helper.result', helperRunId: value.helperRunId, result }
      : null;
  }
  if (value.kind === 'turn.tools.open')
    return hasOnlyKeys(value, ['kind', 'turnRunId', 'requestId']) &&
      isId(value.turnRunId) &&
      isId(value.requestId)
      ? {
          kind: 'turn.tools.open',
          turnRunId: value.turnRunId,
          requestId: value.requestId,
        }
      : null;
  if (value.kind === 'turn.tool.call') {
    if (
      !hasOnlyKeys(value, ['kind', 'turnRunId', 'requestId', 'call']) ||
      !isId(value.turnRunId) ||
      !isId(value.requestId)
    )
      return null;
    const call = parseParentToolCall(value.call);
    return call
      ? {
          kind: 'turn.tool.call',
          turnRunId: value.turnRunId,
          requestId: value.requestId,
          call,
        }
      : null;
  }
  if (value.kind === 'turn.tool.ack') {
    const call: unknown = value.call;
    return hasOnlyKeys(value, ['kind', 'turnRunId', 'call']) &&
      isId(value.turnRunId) &&
      isRecord(call) &&
      hasOnlyKeys(call, ['threadId', 'turnId', 'callId']) &&
      isId(call.threadId) &&
      isId(call.turnId) &&
      isId(call.callId)
      ? {
          kind: 'turn.tool.ack',
          turnRunId: value.turnRunId,
          call: {
            threadId: call.threadId,
            turnId: call.turnId,
            callId: call.callId,
          },
        }
      : null;
  }
  if (
    (value.kind === 'turn.control.result' ||
      value.kind === 'turn.steer.result') &&
    isId(value.turnRunId) &&
    isId(value.requestId)
  ) {
    const { kind, turnRunId, requestId } = value;
    if (hasOnlyKeys(value, ['kind', 'turnRunId', 'requestId', 'error'])) {
      const error = DAEMON_AGENT_HOST_CONTROL_ERRORS.find(
        (known) => known === value.error,
      );
      return error ? { kind, turnRunId, requestId, error } : null;
    }
    if (!hasOnlyKeys(value, ['kind', 'turnRunId', 'requestId', 'result']))
      return null;
    if (kind === 'turn.steer.result') {
      const steered = WorkerAgentTurnSteerResultSchema.safeParse(value.result);
      return steered.success
        ? { kind, turnRunId, requestId, result: steered.data }
        : null;
    }
    const result = WorkerAgentTurnControlResultSchema.safeParse(value.result);
    return result.success
      ? { kind, turnRunId, requestId, result: result.data }
      : null;
  }
  if (
    (value.kind !== 'turn.event' &&
      value.kind !== 'turn.result' &&
      value.kind !== 'turn.ready' &&
      value.kind !== 'turn.starting' &&
      value.kind !== 'turn.revoked' &&
      value.kind !== 'turn.consume.refused') ||
    !isId(value.turnRunId)
  )
    return null;
  const turnRunId = value.turnRunId;
  if (value.kind === 'turn.ready' || value.kind === 'turn.starting')
    return hasOnlyKeys(value, ['kind', 'turnRunId'])
      ? { kind: value.kind, turnRunId }
      : null;
  if (value.kind === 'turn.consume.refused')
    return hasOnlyKeys(value, ['kind', 'turnRunId', 'reason']) &&
      value.reason === 'generation_mismatch'
      ? { kind: 'turn.consume.refused', turnRunId, reason: value.reason }
      : null;
  if (value.kind === 'turn.revoked')
    return hasOnlyKeys(value, ['kind', 'turnRunId', 'consumed']) &&
      typeof value.consumed === 'boolean'
      ? { kind: 'turn.revoked', turnRunId, consumed: value.consumed }
      : null;
  if (value.kind === 'turn.event') {
    if (!hasOnlyKeys(value, ['kind', 'turnRunId', 'event'])) return null;
    const event = WorkerAgentTurnEventSchema.safeParse(asJson(value.event));
    return event.success && event.data.turnRunId === turnRunId
      ? { kind: 'turn.event', turnRunId, event: event.data }
      : null;
  }
  if (!hasOnlyKeys(value, ['kind', 'turnRunId', 'result'])) return null;
  const result = WorkerAgentTurnRunResultSchema.safeParse(value.result);
  return result.success && result.data.turnRunId === turnRunId
    ? { kind: 'turn.result', turnRunId, result: result.data }
    : null;
}

export { isPluginFreeClaudeTurn } from './claude-worker-turn';
export { pinnedConnectionIsRouted } from './pinned-connection';
export {
  codexParentDelegation,
  codexSessionShape,
  hostedCodexTurnRefusal,
  type CodexParentDelegation,
  type HostedCodexRefusal,
} from './codex-worker-turn';
