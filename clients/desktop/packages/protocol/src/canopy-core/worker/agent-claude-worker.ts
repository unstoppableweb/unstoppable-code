import { z, type ZodType } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../definitions';
import {
  CANOPY_ERROR_KINDS,
  type CanopyErrorKind,
  type CanopyErrorPayload,
  CanopyErrorReferenceIdSchema,
  canopyJsonValueSchemaWithin,
  CanopyRetryDirectiveSchema,
} from '../errors';
import { CANOPY_HOST_EXECUTION_MEMBER_OPERATIONS } from '../host-execution';
import { canopyClosedErrorSchema } from '../wire';
import {
  WORKER_AGENT_GRANTS,
  WORKER_AGENT_HELPER_MODEL_MAX,
  WorkerAgentHelperUsageSchema,
} from './agent-helpers';

/*
 * `worker.agent.claudeWorker.run` and `.result` (CAN-9909 W-a1'): one
 * unattended Claude worker session. `run` admits it and answers before it
 * settles; `result` hands the settled value back to its launcher. Spec-first:
 * no composed registry holds them yet. Every error message is fixed: each code
 * has one, and an uncoded error is one of the runtime's own refusals below.
 */

/** Why a worker failed: a closed set, so no host path or provider text. */
export const WORKER_AGENT_CLAUDE_WORKER_FAILURE_REASONS = [
  'disabled',
  'sign_in_required',
  'launch_failed',
  'startup_timeout',
  'timeout',
  'invalid_output',
  'failed',
] as const;

/** Each code's kind and its one message. */
export const WORKER_AGENT_CLAUDE_WORKER_ERRORS = {
  'worker.agent.claudeWorkersDisabled': [
    'failed_precondition',
    'Claude workers are turned off.',
  ],
  'worker.agent.claudeWorkerSignInRequired': [
    'failed_precondition',
    'Claude sign-in is required to run a worker.',
  ],
  'worker.agent.claudeWorkerSignInUnchecked': [
    'failed_precondition',
    'The Claude sign-in could not be checked. Try again.',
  ],
  'worker.agent.claudeWorkerSignInUnsupported': [
    'failed_precondition',
    'Only a Claude subscription login works here, and only for work allowed to use it.',
  ],
  'worker.agent.claudeWorkerLaunchUnavailable': [
    'failed_precondition',
    'No launch is staged for this worker run.',
  ],
  'worker.agent.idempotencyKeyReused': [
    'conflict',
    'This idempotency key was used with other parameters.',
  ],
  'worker.agent.claudeWorkerNotFound': [
    'not_found',
    'No worker run with this id belongs to the caller.',
  ],
} as const satisfies Record<string, readonly [CanopyErrorKind, string]>;
type ClaudeWorkerErrorCode = keyof typeof WORKER_AGENT_CLAUDE_WORKER_ERRORS;

/**
 * The coded refusals a caller may repeat with the same key: they come before
 * the staged run is spent, so nothing was admitted. Every other code is final.
 */
export const WORKER_AGENT_CLAUDE_WORKER_RETRYABLE_ERRORS: ReadonlySet<ClaudeWorkerErrorCode> =
  new Set(['worker.agent.claudeWorkerSignInUnchecked']);

/**
 * The uncoded refusals the dispatcher and the daemon control plane send
 * before or around a handler, each with its fixed message. A pre-handler
 * refusal (a paired computer's id, host execution) is `invalid_argument`, and
 * the daemon's JSON-RPC `-32601` for an unregistered method decodes as
 * `capability_unavailable` with `Unknown method <name>.`, added per operation.
 * The daemon lease-binds every worker operation, so its lease fence refusals
 * (control-plane.ts) are listed too.
 */
export const WORKER_AGENT_CLAUDE_WORKER_RUNTIME_MESSAGES = {
  invalid_argument: [
    'Invalid request metadata.',
    'An idempotency key is required.',
    'An idempotency key is not allowed.',
    'Invalid operation parameters.',
    'The parameters name another computer.',
    'This operation does not accept host execution.',
    'Invalid host execution.',
    'This operation does not accept that host execution member.',
    ...Object.values(CANOPY_HOST_EXECUTION_MEMBER_OPERATIONS).map(
      (rule) => rule.refusal,
    ),
  ],
  unauthenticated: ['Caller authentication is invalid.'],
  permission_denied: ['The caller is not permitted to perform this operation.'],
  not_found: [
    'This operation requires a live client lease on this connection.',
    'The client lease expired.',
  ],
  failed_precondition: [
    'Call core.runtime.initialize first.',
    'The client lease moved to another connection.',
  ],
  capability_unavailable: ['The requested operation is unavailable.'],
  cancelled: ['The operation was cancelled.', 'The client lease was released.'],
  deadline_exceeded: ['The operation deadline was exceeded.'],
  unavailable: ['The runtime is unavailable.', 'The outcome is unknown.'],
  resource_exhausted: ['Too many requests in flight on this connection.'],
  internal: [
    'The operation failed.',
    'The operation returned an invalid error.',
    'The operation returned an invalid result.',
  ],
} as const satisfies Partial<Record<CanopyErrorKind, readonly string[]>>;

const [NEVER, SAME_REQUEST, SAME_KEY] = CanopyRetryDirectiveSchema.options;
const referenceId = CanopyErrorReferenceIdSchema.optional();
const FENCED = new Set<CanopyErrorKind>([
  'not_found',
  'cancelled',
  'failed_precondition',
]);

/**
 * One closed group per kind: the operation's coded variants and its fixed
 * runtime messages. Only the control plane's overload refusal keeps
 * `same_request` on a keyed call; a deadline or an unavailable runtime retries
 * as the operation does, and a keyed call's lease fence may keep its key.
 */
function claudeWorkerErrors(
  name: string,
  codes: readonly ClaudeWorkerErrorCode[],
  retry: typeof SAME_REQUEST | typeof SAME_KEY,
): ZodType<CanopyErrorPayload> {
  const runtime: Partial<Record<CanopyErrorKind, readonly string[]>> = {
    ...WORKER_AGENT_CLAUDE_WORKER_RUNTIME_MESSAGES,
    capability_unavailable: [
      ...WORKER_AGENT_CLAUDE_WORKER_RUNTIME_MESSAGES.capability_unavailable,
      `Unknown method ${name}.`,
    ],
  };
  const kinds = CANOPY_ERROR_KINDS.filter(
    (kind) =>
      runtime[kind] ||
      codes.some((code) => WORKER_AGENT_CLAUDE_WORKER_ERRORS[code][0] === kind),
  );
  return canopyClosedErrorSchema(
    kinds.map((kind) => {
      const coded = codes.filter(
        (code) => WORKER_AGENT_CLAUDE_WORKER_ERRORS[code][0] === kind,
      );
      const fixed = runtime[kind] ?? [];
      const variants = coded.map((code) =>
        z.strictObject({
          kind: z.literal(kind),
          message: z.literal(WORKER_AGENT_CLAUDE_WORKER_ERRORS[code][1]),
          code: z.literal(code),
          referenceId,
          retry: WORKER_AGENT_CLAUDE_WORKER_RETRYABLE_ERRORS.has(code)
            ? SAME_KEY
            : NEVER,
        }),
      );
      const uncoded =
        kind === 'resource_exhausted'
          ? SAME_REQUEST
          : kind === 'deadline_exceeded' ||
              kind === 'unavailable' ||
              (retry === SAME_KEY && FENCED.has(kind))
            ? z.discriminatedUnion('kind', [NEVER, retry])
            : NEVER;
      const [first, ...rest] = fixed;
      const data = first
        ? [
            ...variants,
            z.strictObject({
              kind: z.literal(kind),
              message: z.enum([first, ...rest]),
              referenceId,
              retry: uncoded,
            }),
          ]
        : variants;
      return {
        kind,
        messages: [
          ...coded.map((code) => WORKER_AGENT_CLAUDE_WORKER_ERRORS[code][1]),
          ...fixed,
        ],
        data,
      };
    }),
  );
}

export const WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT = 262_144;
/**
 * Bound on a settled result's `transcriptJsonl`: the session's own transcript
 * rows, the most recent whole lines that fit (helper task records).
 */
export const WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TRANSCRIPT = 262_144;
export const WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_WAIT_MS = 60_000;

const id = z.string().min(1).max(512);
const target = { authorityId: id.optional(), targetId: id.optional() };

export const WorkerAgentClaudeWorkerRunParamsSchema = z.strictObject({
  scope: z.strictObject({
    ...target,
    projectId: id.optional(),
    worktreeId: id.optional(),
    chatId: id.optional(),
  }),
  workerRunId: id,
  /** A host-chosen slug, such as `branch_naming`. */
  kind: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  model: z.string().min(1).max(WORKER_AGENT_HELPER_MODEL_MAX).optional(),
});
/** The admission, returned once the worker is registered and before it settles. */
export const WorkerAgentClaudeWorkerRunResultSchema = z.strictObject({
  workerRunId: id,
  workerId: id,
});

export const WorkerAgentClaudeWorkerResultParamsSchema = z.strictObject({
  scope: z.strictObject(target),
  workerRunId: id,
  waitMs: z
    .int()
    .min(0)
    .max(WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_WAIT_MS)
    .optional(),
});
const settled = {
  workerRunId: id,
  workerId: id,
  usage: WorkerAgentHelperUsageSchema,
  finalText: z.string().max(WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT),
  /** This session's transcript rows (JSONL), size-bounded; omitted if none. */
  transcriptJsonl: z
    .string()
    .max(WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TRANSCRIPT)
    .optional(),
};
export const WorkerAgentClaudeWorkerResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      workerRunId: id,
      workerId: id,
      status: z.enum(['queued', 'starting', 'running']),
    }),
    z.strictObject({
      ...settled,
      status: z.literal('success'),
      /** The accepted structured value; null when no schema was staged. */
      value: canopyJsonValueSchemaWithin(
        WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT,
      ),
    }),
    z.strictObject({
      ...settled,
      status: z.enum(['failure', 'interrupted']),
      reason: z.enum(WORKER_AGENT_CLAUDE_WORKER_FAILURE_REASONS),
    }),
    z.strictObject({ ...settled, status: z.literal('cancelled') }),
  ],
);
export type WorkerAgentClaudeWorkerResult = z.output<
  typeof WorkerAgentClaudeWorkerResultSchema
>;

const worker = {
  plane: 'worker',
  domain: 'agent',
  version: 1,
  placement: 'target-selectable',
} as const;
const RUN = 'worker.agent.claudeWorker.run';
const RESULT = 'worker.agent.claudeWorker.result';

export const WORKER_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.claudeWorker.run': defineCanopyInstruction({
      ...worker,
      idempotency: 'keyed',
      requiredGrants: [WORKER_AGENT_GRANTS.execute],
      params: WorkerAgentClaudeWorkerRunParamsSchema,
      result: WorkerAgentClaudeWorkerRunResultSchema,
      error: claudeWorkerErrors(
        RUN,
        [
          'worker.agent.claudeWorkersDisabled',
          'worker.agent.claudeWorkerSignInRequired',
          'worker.agent.claudeWorkerSignInUnchecked',
          'worker.agent.claudeWorkerSignInUnsupported',
          'worker.agent.claudeWorkerLaunchUnavailable',
          'worker.agent.idempotencyKeyReused',
        ],
        SAME_KEY,
      ),
    }),
  });

export const WORKER_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.agent.claudeWorker.result': defineCanopyQuery({
      ...worker,
      idempotency: 'inherent',
      requiredGrants: [WORKER_AGENT_GRANTS.execute],
      params: WorkerAgentClaudeWorkerResultParamsSchema,
      result: WorkerAgentClaudeWorkerResultSchema,
      error: claudeWorkerErrors(
        RESULT,
        ['worker.agent.claudeWorkerNotFound'],
        SAME_REQUEST,
      ),
    }),
  });

/*
 * The Claude Code hook callback (CAN-9909 B1): what a Claude terminal's hook
 * script posts for each hook event, and what an unattended worker's posts to
 * core-daemon's Canopy tool server. The script forwards Claude's hook JSON
 * verbatim, so the payload stays opaque here; its size is the server's body
 * limit. The answer is Claude's hook-output JSON, or no body.
 */

/** The Claude Code hook events the hook script forwards. */
export const CLAUDE_HOOK_EVENT_NAMES = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'StopFailure',
  'SubagentStart',
  'SubagentStop',
  'Notification',
  'SessionEnd',
  'PostCompact',
] as const;

export type ClaudeHookEventName = (typeof CLAUDE_HOOK_EVENT_NAMES)[number];

export const ClaudeHookCallbackBodySchema = z
  .object({
    hookEventName: z.enum(CLAUDE_HOOK_EVENT_NAMES),
    /** Verbatim Claude hook JSON; the key must be present. */
    hookPayload: z.unknown(),
  })
  .refine((body) => 'hookPayload' in body, {
    message: 'hookPayload is required.',
  });

export interface ClaudeHookCallbackBody {
  hookEventName: ClaudeHookEventName;
  hookPayload: unknown;
}

/** Claude's hook-output JSON, as a hook route answers with it. */
export type ClaudeHookReply = Record<string, unknown>;
