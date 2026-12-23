/*
 * The private protocol between the daemon and its agent host (CAN-6995 S5b,
 * S5c-1). Structured-clone values on the execution host channel; nothing
 * here is a wire operation.
 *
 * Two host lifetimes share it. A reap host gets one `reap` request, answers
 * once and exits. A serving host (S5c-1) gets `serve` first, answers
 * `serving`, then runs the turns the daemon sends it until the daemon stops
 * it. Every message a serving host sends is a reply to a run the daemon
 * sent: a turn's events and its result, a subagent run's result, or a
 * helper run's result (CAN-9909). Anything else is a non-reply post,
 * which the daemon refuses with `refused` and forwards nowhere; no host post
 * reaches the owner channel in this slice.
 */
import {
  CORE_AGENT_PROCESS_PIDS_MAX,
  CoreAgentClaudeProcessRecordSchema,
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
  type WorkerAgentTurnSteerParams,
  type WorkerAgentTurnSteerResult,
} from '@canopy/protocol/canopy-core';

export const DAEMON_AGENT_HOST_PROTOCOL = 'canopy.daemon-agent-host.v1';

export const CLOUD_REVIEW_REFUSAL =
  'The background service cannot start a cloud review with its own login.';
export const LOCAL_INFORMATION_REFUSAL =
  'The background service cannot run this command. It would send information from this computer, such as agent sessions, to the model using the service’s login.';
export const SUBAGENT_REFUSAL =
  'The background service cannot start subagents with its own login.';

/** Only fixed custody explanations may supplement the validated refusal summary. */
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

/**
 * The daemon agent host's own previous records (CAN-9909): its slice of each
 * PID file, which the daemon reads and clears. The host never opens the PID
 * files, and never sees Electron main's slice, so it cannot reap main's
 * live CLIs or app-servers.
 */
export interface DaemonAgentHostReapRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'reap';
  readonly cliProcesses: readonly CoreAgentClaudeProcessRecord[];
  readonly appServers: {
    readonly pids: readonly number[];
    /** When the slice was recorded; a PID started after it was reused. */
    readonly recordedAtMs: number | null;
  };
}

/** Reaping requests only; the name predates the serving host. */
export type DaemonAgentHostRequest = DaemonAgentHostReapRequest;

/** The first message to a serving host. */
export interface DaemonAgentHostServeRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'serve';
}

/**
 * The provider session a turn starts in, as the shared launch resolver read
 * it from the launch: the id to resume, or null for a new session.
 */
export interface DaemonAgentTurnSession {
  readonly providerSessionId: string | null;
}

export interface DaemonAgentHostTurnRunRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.run';
  readonly turnRunId: string;
  /** The run's params; they always carry the launch. */
  readonly params: WorkerAgentTurnRunParams;
  readonly session: DaemonAgentTurnSession;
  /** The launch attempt the run serves, carried for the binding (AQ-5b1). */
  readonly attempt?: DaemonAgentTurnAttempt;
}

/** A chat turn launch attempt and its admission generation (R4). */
export interface DaemonAgentTurnAttempt {
  readonly attemptRef: string;
  readonly generation: number;
}

/**
 * The R4 worker binding (CAN-9909 AQ-5b1). A served turn is prepared, then
 * the host posts `turn.ready` and waits: it hands the prompt to a provider
 * only on `turn.consume`, the run's single enqueue permission, whose
 * `generation` must match the run's attempt (0 without one). `turn.revoke`
 * before consumption starts nothing; after it, it cancels the turn. The
 * host answers `turn.revoked` with whether the permission was spent, and a
 * consume whose generation does not match with `turn.consume.refused`.
 */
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

/**
 * Only independently resolved non-Claude turns can use the legacy host.
 * The current launch has neither the routing and Claude admission blocks
 * nor proof of a workspace-bound child cwd, secret independence or prompt
 * consumption. Root existence and an admitted approval prove none of these.
 * Keep this restriction off the portable schema used by local shadows.
 */
export function canServeLegacyDaemonTurn(
  params: WorkerAgentTurnRunParams,
  resolveHarness: (model: string) => WorkerAgentHarness | undefined,
): boolean {
  const { launch, providerId, model } = params;
  if (!launch || providerId === 'claude') return false;

  // A managed model can override a captured harness. An unknown model or
  // ambiguous default cannot establish that the Claude path is excluded.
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
  if (model !== null && effective !== harness) return false;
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
}

/**
 * A control for a running turn (CAN-9909 S2). The host answers each one with
 * `turn.control.result` naming its `requestId`; it serves `answerWait` only.
 */
export interface DaemonAgentHostTurnControlRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.control';
  readonly turnRunId: string;
  readonly requestId: string;
  readonly control: WorkerAgentTurnControlParams['control'];
}

/** A steer for a running turn, answered by `turn.steer.result` (CAN-9909 S1). */
export interface DaemonAgentHostTurnSteerRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.steer';
  readonly turnRunId: string;
  readonly requestId: string;
  readonly steer: Omit<WorkerAgentTurnSteerParams, 'turnRunId'>;
}

/** Why a host could not apply a control or steer; no text crosses. */
export const DAEMON_AGENT_HOST_CONTROL_ERRORS = [
  'run_not_found',
  'unavailable',
  'invalid_answers',
  'generation_stale',
] as const;

const SteerSchema = WorkerAgentTurnSteerParamsSchema.omit({ turnRunId: true });

/**
 * A subagent run (CAN-9909): always from its portable launch, since the
 * daemon stages none. Its result is the run's only reply.
 */
export interface DaemonAgentHostSubagentRunRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'subagent.run';
  readonly subagentRunId: string;
  /** The run's params; they always carry the launch. */
  readonly params: WorkerAgentSubagentRunParams;
}

export interface DaemonAgentHostSubagentCancelRequest {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'subagent.cancel';
  readonly subagentRunId: string;
}

/** The most entries a helper's env override or JSON record may carry. */
export const DAEMON_AGENT_HELPER_MAX_ENTRIES = 64;
/** The longest env override value, as the owner channel bounds it. */
export const DAEMON_AGENT_HELPER_MAX_ENV_VALUE = 4_096;
/** The longest Codex provider block a helper run carries, as JSON text. */
const DAEMON_AGENT_HELPER_MAX_CODEX_CONFIG = 65_536;
/** The longest prompt text a helper run carries. */
export const DAEMON_AGENT_HELPER_MAX_PROMPT = 1_048_576;

/**
 * What the agent host needs to run one structured helper (CAN-9909 B2): the
 * routed model and provider, the prompts and output schema, and the route's
 * env override. The caller's result predicate stays in the daemon, which
 * picks the first candidate it accepts. The env override can carry an AI
 * Credits or account-proxy credential: it goes into the provider's child env
 * and nowhere else, and no reply carries text the provider produced on
 * failure. A Codex helper (B2c) carries the route's Codex provider block
 * instead, which goes into its thread config and nowhere else.
 */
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
  /** The Codex provider block of a Codex route (B2c); JSON only. */
  readonly codexConfig?: Readonly<Record<string, unknown>>;
  /**
   * A Claude or Ollama helper whose every attempt starts a new session and
   * saves none (Workflow Advisor, CAN-9910): a retry resends the prompt.
   */
  readonly freshSession?: true;
  /**
   * A Codex helper's admitted speed (CAN-9910). Ultra fast is never sent:
   * only a catalog check can admit it, and the daemon has none.
   */
  readonly codexSpeed?: 'standard' | 'fast';
  /**
   * A Codex helper asked again, on a new thread, when its answer does not
   * parse or fails the output schema: three attempts in all (CAN-9910).
   */
  readonly retryMalformedOutput?: true;
  /**
   * A connector read (CAN-9909, CAN-10503): runs on native Claude only,
   * never with `envOverride`, and returns its bounded raw SDK events.
   */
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

/** Usage a helper run reports: optional non-negative numbers only. */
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
  /** The provider failed or answered with an error. */
  'provider_failed',
  'provider_usage_limit',
  /** This host composes no runner for the helper's provider. */
  'no_runner',
  /** A connector read stopped at init before its tool was available. */
  'connector_read_unavailable',
  /** A connector read's raw SDK events exceeded the capture bounds. */
  'connector_read_events_overflow',
] as const;

/**
 * A helper run's outcome. `candidates` are the JSON values the provider
 * answered with, in the order the caller's predicate should try them. A
 * failure carries a fixed reason, never provider or error text. A connector
 * read also returns its bounded raw SDK events (on completion, init
 * unavailability, overflow, provider failure, or cancellation) so the caller
 * can inspect init, tool-call pairing, usage and structured failure signals.
 */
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

/*
 * CAN-9909 B5a: a daemon-hosted Codex parent's delegation tools. The one
 * kind of post a serving host makes that is not a reply: it asks the
 * daemon for the tools of a run the daemon sent it (`turn.tools.open`),
 * calls one (`turn.tool.call`), and acknowledges a delivered result
 * (`turn.tool.ack`). The daemon answers only a run it bound, on the host it
 * posted the run to, and takes the parent's identity from that run's
 * accepted launch, never from these messages or the tool's arguments.
 */
export const DAEMON_AGENT_PARENT_TOOLS_MAX = 16;
export const DAEMON_AGENT_PARENT_TOOL_SPEC_MAX_BYTES = 65_536;
export const DAEMON_AGENT_PARENT_GUIDANCE_MAX = 16_384;
export const DAEMON_AGENT_PARENT_TOOL_ARGUMENTS_MAX_BYTES = 262_144;
export const DAEMON_AGENT_PARENT_TOOL_RESULT_MAX_BYTES = 1_048_576;

/** A Codex dynamic tool the daemon advertises to a parent's thread. */
export interface DaemonAgentParentTool {
  readonly type: 'function';
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly deferLoading: false;
}

/** The native ids and input of one parent tool call, as the thread sent it. */
export interface DaemonAgentParentToolCall {
  readonly threadId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly namespace: string | null;
  readonly tool: string;
  readonly arguments: unknown;
}

/** A parent tool call's answer, in the Codex dynamic tool response shape. */
export interface DaemonAgentParentToolResponse {
  readonly contentItems: readonly {
    readonly type: 'inputText';
    readonly text: string;
  }[];
  readonly success: boolean;
}

/** The daemon's answer to `turn.tools.open`; null tools offers none. */
export interface DaemonAgentHostTurnToolsReply {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.tools';
  readonly turnRunId: string;
  readonly requestId: string;
  readonly tools: readonly DaemonAgentParentTool[] | null;
  readonly guidance: string | null;
}

/** The daemon's answer to `turn.tool.call`. */
export interface DaemonAgentHostTurnToolResult {
  readonly protocol: typeof DAEMON_AGENT_HOST_PROTOCOL;
  readonly kind: 'turn.tool.result';
  readonly turnRunId: string;
  readonly requestId: string;
  readonly response: DaemonAgentParentToolResponse;
}

export const DAEMON_AGENT_HOST_REFUSAL_REASONS = [
  /** The host posted something that answers no turn the daemon sent. */
  'not_a_reply',
] as const;

export type DaemonAgentHostRefusalReason =
  (typeof DAEMON_AGENT_HOST_REFUSAL_REASONS)[number];

/** The daemon's typed answer to a non-reply post. */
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

/** What a serving host sends: each one answers a turn the daemon sent. */
export type DaemonAgentHostServingReply =
  | { readonly kind: 'serving' }
  | { readonly kind: 'turn.ready'; readonly turnRunId: string }
  | {
      readonly kind: 'turn.revoked';
      readonly turnRunId: string;
      /** Whether the run's enqueue permission had been spent. */
      readonly consumed: boolean;
    }
  | {
      /**
       * A consume the host did not spend, because its generation is not the
       * run's attempt. Nothing started; the run stays unspent until revoked.
       */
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

/**
 * A host message arrives by structured clone. Its event is read again as
 * JSON, so only plain data reaches the turn's sink, whatever realm decoded
 * the message; undefined when it is not JSON.
 */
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

/** A parent tool call's ids and bounded JSON input, or null (CAN-9909 B5a). */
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

/** A Codex provider block: a bounded JSON record; null when malformed. */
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

/** A helper run's input as the host reads it; null when malformed. */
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
    // Only a Codex helper carries a Codex provider block.
    (codexConfig !== undefined && value.provider !== 'codex') ||
    codexConfig === null ||
    // A connector read runs only on native Claude with no env override.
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
    // A fresh session is a Claude launch option; a speed is a Codex one.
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
    ...(codexConfig !== undefined && { codexConfig }),
    ...(value.freshSession === true && { freshSession: true }),
    ...(codexSpeed !== undefined && { codexSpeed }),
    ...(value.retryMalformedOutput === true && {
      retryMalformedOutput: true,
    }),
    ...(connectorRead !== undefined && { connectorRead }),
  };
}

/** Reads reported usage, keeping only known non-negative finite numbers. */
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

/** A serving host's reading of a daemon message; null when it is none. */
export function parseDaemonAgentHostServingMessage(
  value: unknown,
): DaemonAgentHostServingMessage | null {
  if (!isRecord(value) || value.protocol !== DAEMON_AGENT_HOST_PROTOCOL)
    return null;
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
    // Answers are JSON values: read them as this realm's JSON.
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
  // CAN-9909 B5a: the daemon's answers to a parent's tool requests.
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

/**
 * The daemon's reading of a serving host's message; null when it is not a
 * well-formed reply. Whether it answers a turn the daemon sent is the
 * daemon's own check.
 */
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
  // CAN-9909 B5a: a parent's tool requests; the daemon checks the run.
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
      value.kind !== 'turn.revoked' &&
      value.kind !== 'turn.consume.refused') ||
    !isId(value.turnRunId)
  )
    return null;
  const turnRunId = value.turnRunId;
  if (value.kind === 'turn.ready')
    return hasOnlyKeys(value, ['kind', 'turnRunId'])
      ? { kind: 'turn.ready', turnRunId }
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
export {
  codexParentDelegation,
  codexSessionShape,
  hostedCodexTurnRefusal,
  type CodexParentDelegation,
  type HostedCodexRefusal,
} from './codex-worker-turn';
