import { z } from 'zod';
import { boundedRecord } from '../../bounded-record';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

const id = z.string().min(1).max(512);
const SAFE_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const taskId = z.string().regex(SAFE_TASK_ID_RE).max(512);
const TASK_OUTPUT_GENERATION_RE = /^[0-9a-f]{16}$/;

export const CORE_ACTIVITY_GRANTS = {
  read: 'core.activity.read',
  write: 'core.activity.write',
} as const;

export const CORE_ACTIVITY_ERROR_CODES = [
  'core.activity.agentHostUnavailable',
  'core.activity.outputPolling.daemonUnavailable',
] as const;

export type CoreActivityErrorCode = (typeof CORE_ACTIVITY_ERROR_CODES)[number];

const CoreActivityQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_ACTIVITY_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

const CoreActivityInstructionErrorSchema = inherentOperationErrorSchema(
  CORE_ACTIVITY_ERROR_CODES,
);

export const CORE_ACTIVITY_OUTPUT_POLLING_LINES_MAX = 10_000;
export const CORE_ACTIVITY_OUTPUT_POLLING_LINE_BYTES_MAX = 512 * 1024;
export const CORE_ACTIVITY_TASK_OUTPUT_LINES_MAX = 2_000;
export const CORE_ACTIVITY_TASK_OUTPUT_LINE_BYTES_MAX = 256 * 1024;
export const CORE_ACTIVITY_LIVE_BG_TASKS_CHATS_MAX = 500;
export const CORE_ACTIVITY_LIVE_BG_TASKS_PER_CHAT_MAX = 200;

/**
 * Starts daemon-hosted confined polling of a background task's output file
 * under the daemon's own temp folders (`activity:start-output-polling`,
 * CAN-9912). The daemon never accepts caller-supplied output roots.
 */
export const CoreActivityOutputPollingStartParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  taskId,
  /** Absolute path resolved and checked under temp roots. */
  outputFile: z.string().min(1).max(4096),
  /**
   * Optional path string echoed in pushed output events (for example, a
   * relative path named by the requesting window, CAN-10386). Defaults to
   * `outputFile` when omitted.
   */
  displayOutputFile: z.string().min(1).max(4096).optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreActivityOutputPollingStartParams = z.output<
  typeof CoreActivityOutputPollingStartParamsSchema
>;

export const CoreActivityOutputPollingStartResultSchema = z.strictObject({
  started: z.boolean(),
});
export type CoreActivityOutputPollingStartResult = z.output<
  typeof CoreActivityOutputPollingStartResultSchema
>;

/**
 * Stops one poller (when `taskId` is set) or every poller for a chat session
 * (when `taskId` is omitted). With `flush: true`, joins any in-flight read,
 * drains unread bytes within a bounded timeout, and emits any remaining
 * partial line before discarding the poller(s).
 */
export const CoreActivityOutputPollingStopParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  taskId: taskId.optional(),
  flush: z.boolean().optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreActivityOutputPollingStopParams = z.output<
  typeof CoreActivityOutputPollingStopParamsSchema
>;

export const CoreActivityOutputPollingStopResultSchema = z.strictObject({
  stopped: z.number().int().nonnegative(),
});
export type CoreActivityOutputPollingStopResult = z.output<
  typeof CoreActivityOutputPollingStopResultSchema
>;

export const CoreActivityOutputPollingEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreActivityOutputPollingEventsParams = z.output<
  typeof CoreActivityOutputPollingEventsParamsSchema
>;

export const CoreActivityOutputPollingEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const CoreActivityOutputPollingEventsItemSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  taskId,
  outputFile: z.string().min(1).max(4096),
  lines: z
    .array(z.string().max(CORE_ACTIVITY_OUTPUT_POLLING_LINE_BYTES_MAX))
    .max(CORE_ACTIVITY_OUTPUT_POLLING_LINES_MAX),
});
export type CoreActivityOutputPollingEventsItem = z.output<
  typeof CoreActivityOutputPollingEventsItemSchema
>;

export const CoreActivityOutputPollingEventsEndSchema =
  CanopyStreamEndSchema.extend({
    error: CoreActivityQueryErrorSchema.nullable(),
  });

/**
 * Stops a live background process owned by the daemon's agent session host
 * (`activity:stop-bg-process`, CAN-9912).
 */
export const CoreActivityBgProcessStopParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  taskId,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreActivityBgProcessStopParams = z.output<
  typeof CoreActivityBgProcessStopParamsSchema
>;

export const CoreActivityBgProcessStopOutcomeSchema = z.enum([
  'stopped',
  'already-finished',
  'session-ended',
]);
export type CoreActivityBgProcessStopOutcome = z.output<
  typeof CoreActivityBgProcessStopOutcomeSchema
>;

export const CoreActivityBgProcessStopResultSchema = z.strictObject({
  outcome: CoreActivityBgProcessStopOutcomeSchema,
});
export type CoreActivityBgProcessStopResult = z.output<
  typeof CoreActivityBgProcessStopResultSchema
>;

export const CoreActivityLiveBgTaskUsageSchema = z.strictObject({
  totalTokens: z.number().optional(),
  toolUses: z.number().optional(),
  durationMs: z.number().optional(),
});

export const CoreActivityLiveBgTaskSchema = z.strictObject({
  taskId: z.string().min(1).max(512),
  toolUseId: z.string().max(512).optional(),
  description: z.string().max(8192).optional(),
  taskType: z.string().max(256).optional(),
  workflowName: z.string().max(2048).optional(),
  spawnDepth: z.number().int().nonnegative().optional(),
  isBackgrounded: z.boolean().optional(),
  status: z.enum(['pending', 'running', 'paused']).optional(),
  phase: z.string().max(512).optional(),
  summary: z.string().max(8192).optional(),
  usage: CoreActivityLiveBgTaskUsageSchema.optional(),
  stoppable: z.literal(false).optional(),
  runId: z.string().max(512).optional(),
});
export type CoreActivityLiveBgTask = z.output<
  typeof CoreActivityLiveBgTaskSchema
>;

export const CoreActivityLiveBgTasksChatStateSchema = z.strictObject({
  sessionActive: z.boolean(),
  liveTasks: z
    .array(CoreActivityLiveBgTaskSchema)
    .max(CORE_ACTIVITY_LIVE_BG_TASKS_PER_CHAT_MAX),
});
export type CoreActivityLiveBgTasksChatState = z.output<
  typeof CoreActivityLiveBgTasksChatStateSchema
>;

/**
 * Lists live background tasks per chat for a worktree
 * (`activity:list-live-bg-tasks`, CAN-9912).
 */
export const CoreActivityLiveBgTasksListParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreActivityLiveBgTasksListParams = z.output<
  typeof CoreActivityLiveBgTasksListParamsSchema
>;

export const CoreActivityLiveBgTasksListResultSchema = z.strictObject({
  chats: boundedRecord(
    z.record(
      z.string().min(1).max(512),
      CoreActivityLiveBgTasksChatStateSchema,
    ),
    CORE_ACTIVITY_LIVE_BG_TASKS_CHATS_MAX,
    `At most ${String(CORE_ACTIVITY_LIVE_BG_TASKS_CHATS_MAX)} chats may be returned`,
  ),
});
export type CoreActivityLiveBgTasksListResult = z.output<
  typeof CoreActivityLiveBgTasksListResultSchema
>;

/**
 * Reads a background task's recorded output by ids alone
 * (`activity:read-task-output`, CAN-8752 / CAN-9912).
 */
export const CoreActivityTaskOutputReadParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  taskId,
  fromOffset: z.number().int().nonnegative().optional(),
  generation: z.string().regex(TASK_OUTPUT_GENERATION_RE).optional(),
  /**
   * When true (paired remote window), keeps an unterminated final line back
   * and returns `not_found` if the page is not bounded by complete lines.
   */
  requireWholeLines: z.boolean().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreActivityTaskOutputReadParams = z.output<
  typeof CoreActivityTaskOutputReadParamsSchema
>;

export const CoreActivityTaskOutputReadResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('ok'),
      lines: z
        .array(z.string().max(CORE_ACTIVITY_TASK_OUTPUT_LINE_BYTES_MAX))
        .max(CORE_ACTIVITY_TASK_OUTPUT_LINES_MAX),
      nextOffset: z.number().int().nonnegative(),
      reset: z.boolean(),
      truncated: z.boolean(),
      done: z.boolean(),
      generation: z.string().regex(TASK_OUTPUT_GENERATION_RE).optional(),
    }),
    z.strictObject({
      status: z.literal('not_found'),
    }),
  ],
);
export type CoreActivityTaskOutputReadResult = z.output<
  typeof CoreActivityTaskOutputReadResultSchema
>;

/**
 * Peer-bound reverse host-request bridge for the daemon's live background-task
 * host (`core.activity.bgTasks.hostRequests` /
 * `core.activity.bgTasks.hostRequest.respond`, CAN-9912). The daemon serves
 * `core.activity.{liveBgTasks.list,taskOutput.read,bgProcess.stop}` itself
 * (admission, ids, confined paging, stop outcomes, in-flight stop coalescing)
 * and asks the agent session host that runs the provider processes (Electron
 * main until #12932 moves agent sessions into core-daemon) for the live-task
 * snapshot, a task's recorded output file, and the stop effect.
 */
export const CoreActivityBgTasksHostRequestPayloadSchema = z.discriminatedUnion(
  'action',
  [
    z.strictObject({
      action: z.literal('liveTasks.snapshot'),
      projectId: id,
      worktreeId: id,
    }),
    z.strictObject({
      action: z.literal('taskOutput.resolve'),
      projectId: id,
      worktreeId: id,
      chatId: id,
      taskId,
    }),
    z.strictObject({
      action: z.literal('task.stop'),
      projectId: id,
      worktreeId: id,
      chatId: id,
      taskId,
    }),
  ],
);
export type CoreActivityBgTasksHostRequestPayload = z.output<
  typeof CoreActivityBgTasksHostRequestPayloadSchema
>;

export const CoreActivityBgTasksHostRequestsItemSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('request'),
      requestId: id,
      payload: CoreActivityBgTasksHostRequestPayloadSchema,
    }),
    z.strictObject({
      kind: z.literal('withdrawal'),
      requestId: id,
      reason: z.enum(['cancelled', 'timed_out', 'closed']),
    }),
  ],
);
export type CoreActivityBgTasksHostRequestsItem = z.output<
  typeof CoreActivityBgTasksHostRequestsItemSchema
>;

export const CoreActivityRecordedTaskOutputSchema = z.strictObject({
  outputFile: z.string().min(1).max(4096),
  live: z.boolean(),
});
export type CoreActivityRecordedTaskOutput = z.output<
  typeof CoreActivityRecordedTaskOutputSchema
>;

export const CoreActivityBgTasksHostResponsePayloadSchema =
  z.discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('liveTasks.snapshot'),
      chats: CoreActivityLiveBgTasksListResultSchema.shape.chats,
    }),
    z.strictObject({
      action: z.literal('taskOutput.resolve'),
      recorded: CoreActivityRecordedTaskOutputSchema.nullable(),
    }),
    z.strictObject({
      action: z.literal('task.stop'),
      outcome: CoreActivityBgProcessStopOutcomeSchema,
    }),
  ]);
export type CoreActivityBgTasksHostResponsePayload = z.output<
  typeof CoreActivityBgTasksHostResponsePayloadSchema
>;

export const CoreActivityBgTasksHostErrorSchema = z.strictObject({
  kind: z.enum([
    'invalid_argument',
    'failed_precondition',
    'unavailable',
    'permission_denied',
    'internal',
  ]),
  message: z.string().min(1).max(4096),
});
export type CoreActivityBgTasksHostError = z.output<
  typeof CoreActivityBgTasksHostErrorSchema
>;

export const CoreActivityBgTasksHostRequestsParamsSchema = z.strictObject({
  cursor: z.null().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreActivityBgTasksHostRequestsParams = z.output<
  typeof CoreActivityBgTasksHostRequestsParamsSchema
>;

export const CoreActivityBgTasksHostRequestsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: z.null(),
});

export const CoreActivityBgTasksHostRequestsEndSchema =
  CanopyStreamEndSchema.extend({
    error: CoreActivityInstructionErrorSchema.nullable(),
  });

export const CoreActivityBgTasksHostRequestRespondParamsSchema = z.strictObject(
  {
    requestId: id,
    outcome: z.discriminatedUnion('ok', [
      z.strictObject({
        ok: z.literal(true),
        value: CoreActivityBgTasksHostResponsePayloadSchema,
      }),
      z.strictObject({
        ok: z.literal(false),
        error: CoreActivityBgTasksHostErrorSchema,
      }),
    ]),
    _meta: CanopyRequestMetadataSchema.optional(),
  },
);
export type CoreActivityBgTasksHostRequestRespondParams = z.output<
  typeof CoreActivityBgTasksHostRequestRespondParamsSchema
>;

export const CoreActivityBgTasksHostRequestRespondResultSchema = z.strictObject(
  {
    settled: z.boolean(),
  },
);
export type CoreActivityBgTasksHostRequestRespondResult = z.output<
  typeof CoreActivityBgTasksHostRequestRespondResultSchema
>;

const common = {
  plane: 'core' as const,
  domain: 'activity' as const,
  version: 1,
  placement: 'core-only' as const,
  idempotency: 'inherent' as const,
};

/** Daemon-only activity background-task queries; never in Electron in-process registry. */
export const CORE_ACTIVITY_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.activity.liveBgTasks.list': defineCanopyQuery({
      ...common,
      requiredGrants: [CORE_ACTIVITY_GRANTS.read],
      params: CoreActivityLiveBgTasksListParamsSchema,
      result: CoreActivityLiveBgTasksListResultSchema,
      error: CoreActivityQueryErrorSchema,
    }),
    'core.activity.taskOutput.read': defineCanopyQuery({
      ...common,
      requiredGrants: [CORE_ACTIVITY_GRANTS.read],
      params: CoreActivityTaskOutputReadParamsSchema,
      result: CoreActivityTaskOutputReadResultSchema,
      error: CoreActivityQueryErrorSchema,
    }),
  },
);

/** Daemon-only activity output-polling and background-process instructions. */
export const CORE_ACTIVITY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.activity.outputPolling.start': defineCanopyInstruction({
      ...common,
      requiredGrants: [CORE_ACTIVITY_GRANTS.write],
      params: CoreActivityOutputPollingStartParamsSchema,
      result: CoreActivityOutputPollingStartResultSchema,
      error: CoreActivityInstructionErrorSchema,
    }),
    'core.activity.outputPolling.stop': defineCanopyInstruction({
      ...common,
      requiredGrants: [CORE_ACTIVITY_GRANTS.write],
      params: CoreActivityOutputPollingStopParamsSchema,
      result: CoreActivityOutputPollingStopResultSchema,
      error: CoreActivityInstructionErrorSchema,
    }),
    'core.activity.bgProcess.stop': defineCanopyInstruction({
      ...common,
      requiredGrants: [CORE_ACTIVITY_GRANTS.write],
      params: CoreActivityBgProcessStopParamsSchema,
      result: CoreActivityBgProcessStopResultSchema,
      error: CoreActivityInstructionErrorSchema,
    }),
    'core.activity.bgTasks.hostRequest.respond': defineCanopyInstruction({
      ...common,
      requiredGrants: [CORE_ACTIVITY_GRANTS.write],
      params: CoreActivityBgTasksHostRequestRespondParamsSchema,
      result: CoreActivityBgTasksHostRequestRespondResultSchema,
      error: CoreActivityInstructionErrorSchema,
    }),
  });

/**
 * Daemon-only streams: polled background output batches to desktop main, and
 * the live background-task host-request bridge (CAN-9912).
 */
export const CORE_ACTIVITY_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.activity.outputPolling.events': defineCanopyStream({
      ...common,
      requiredGrants: [CORE_ACTIVITY_GRANTS.read],
      params: CoreActivityOutputPollingEventsParamsSchema,
      openResult: CoreActivityOutputPollingEventsOpenResultSchema,
      item: CoreActivityOutputPollingEventsItemSchema,
      end: CoreActivityOutputPollingEventsEndSchema,
      error: CoreActivityQueryErrorSchema,
    }),
    'core.activity.bgTasks.hostRequests': defineCanopyStream({
      ...common,
      requiredGrants: [CORE_ACTIVITY_GRANTS.write],
      params: CoreActivityBgTasksHostRequestsParamsSchema,
      openResult: CoreActivityBgTasksHostRequestsOpenResultSchema,
      item: CoreActivityBgTasksHostRequestsItemSchema,
      end: CoreActivityBgTasksHostRequestsEndSchema,
      error: CoreActivityInstructionErrorSchema,
    }),
  },
);
