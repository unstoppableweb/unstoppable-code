import { z } from 'zod';
import {
  activitySchema,
  chatSummarySchema,
  diffFileSchema,
  diffResultSchema,
  fileListInputSchema,
  fileReadInputSchema,
  pipelineListInputSchema,
  pipelineRunGetInputSchema,
  planGetInputSchema,
  planListInputSchema,
  projectGroupListInputSchema,
  projectGroupListResultSchema,
  queueItemSchema,
  readMetadataShape,
  taskChatArchiveInputSchema,
  taskChatArchiveResultSchema,
  taskChatCancelInputSchema,
  taskChatCancelResultSchema,
  taskChatMessageSchema,
  taskChatCreateInputSchema,
  taskChatCreateResultSchema,
  taskChatDeliverableGetInputSchema,
  taskChatDeliverableListInputSchema,
  taskChatGetInputSchema,
  taskChatGetResultSchema,
  taskChatListInputSchema,
  taskChatListResultSchema,
  taskChatMessagesInputSchema,
  taskChatPluginsListInputSchema,
  taskChatPluginsListResultSchema,
  taskChatQueueUpdateInputSchema,
  taskChatQueueUpdateResultSchema,
  taskChatRespondInputSchema,
  taskChatRespondResultSchema,
  taskChatSendInputSchema,
  taskChatSendResultSchema,
  taskChatUpdateInputSchema,
  taskChatUpdateResultSchema,
  taskChatUpdateResultSchemaForInput,
  taskChatWaitInputSchema,
  taskChatWaitResultSchema,
  taskCreateInputSchema,
  taskCreateRefListInputSchema,
  taskCreateRefListResultSchema,
  taskCreateResultSchema,
  taskCreateResultSchemaForInput,
  taskDeleteInputSchema,
  taskDeleteResultSchema,
  taskDiffGetInputSchema,
  taskGetInputSchema,
  taskGetResultSchema,
  taskHookListInputSchema,
  taskHookListResultSchema,
  taskHookPauseSetInputSchema,
  taskHookPauseSetResultSchema,
  taskHookPauseSetResultSchemaForInput,
  taskHookSummarySchema,
  taskListInputSchema,
  taskListItemSchema,
  taskListResultSchema,
  taskPullRequestGetInputSchema,
  taskSummarySchema,
  taskUpdateInputSchema,
  taskUpdateResultSchema,
  taskUpdateResultSchemaForInput,
  taskWaitInputSchema,
  taskWaitResultSchema,
} from '@canopy/protocol/portable-tasks';
import {
  deliverableGetResultSchema as existingDeliverableGetResultSchema,
  deliverablePageSchema as existingDeliverablePageSchema,
  filePageSchema as existingFilePageSchema,
  fileReadResultSchema as existingFileReadResultSchema,
  pipelinePageSchema as existingPipelinePageSchema,
  pipelineRunGetResultSchema as existingPipelineRunGetResultSchema,
  pipelineRunSchema as existingPipelineRunSchema,
  planGetResultSchema as existingPlanGetResultSchema,
  planPageSchema as existingPlanPageSchema,
  pullRequestResultSchema as existingPullRequestResultSchema,
} from './content';
import { hostIdSchema } from './index';

const uuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const hostObservationKindSchema = z.enum([
  'authority',
  'server_held',
  'host_rebuilt',
  'host_rpc',
  'host_cache',
  'relay_registry',
]);
const hostDiffFileSchema = diffFileSchema.extend({ host: hostIdSchema });

export const hostTaskDiffGetResultSchema = diffResultSchema.extend({
  host: hostIdSchema,
  files: z.array(hostDiffFileSchema).max(200),
  observationKind: hostObservationKindSchema,
});

const hostTaskChatMessageSchema = taskChatMessageSchema.safeExtend({
  host: hostIdSchema,
});

export const hostTaskChatMessagesResultSchema = z.strictObject({
  host: hostIdSchema,
  items: z.array(hostTaskChatMessageSchema).max(100),
  nextCursor: uuidSchema.nullable(),
  source: readMetadataShape.source,
  observationKind: hostObservationKindSchema,
  observedAt: readMetadataShape.observedAt,
  repliedAt: readMetadataShape.repliedAt,
});

const hostInput = { host: hostIdSchema };

export const hostTaskSummarySchema = taskSummarySchema;
export type HostTaskSummary = z.infer<typeof hostTaskSummarySchema>;

export const hostChatSummarySchema = chatSummarySchema;
export type HostChatSummary = z.infer<typeof hostChatSummarySchema>;

export const hostTaskActivitySchema = activitySchema;
export type HostTaskActivity = z.infer<typeof hostTaskActivitySchema>;

export const hostTaskQueueItemSchema = queueItemSchema;
export type HostTaskQueueItem = z.infer<typeof hostTaskQueueItemSchema>;

export const hostTaskListInputSchema =
  taskListInputSchema.safeExtend(hostInput);
export type HostTaskListInput = z.infer<typeof hostTaskListInputSchema>;

export const hostTaskListItemSchema = taskListItemSchema;
export type HostTaskListItem = z.infer<typeof hostTaskListItemSchema>;

/**
 * Set when a paired desktop's chat activity could not be read, so its rows
 * can show running work as idle. Absent when activity was read.
 */
const activityUnavailableSchema = z
  .literal(true)
  .optional()
  .describe(
    'Chat activity could not be read from this host, so rows can show running work as idle. Try again for current activity.',
  );

export const hostTaskListResultSchema = taskListResultSchema.safeExtend({
  host: hostIdSchema,
  items: z.array(hostTaskListItemSchema).max(50),
  activityUnavailable: activityUnavailableSchema,
});
export type HostTaskListResult = z.infer<typeof hostTaskListResultSchema>;

/** `task_list` with `host: "all"` lists every host this connection can use. */
export const TASK_LIST_ALL_HOSTS = 'all';
/** host_list holds up to 100 connected hosts plus linux-managed. */
export const TASK_LIST_MAX_HOSTS = 101;

const taskListHostArgumentSchema = z
  .union([hostIdSchema, z.literal(TASK_LIST_ALL_HOSTS)])
  .describe(
    'A host ID from host_list, or "all" for every host this connection can use. With "all", hosts reports any host that could not be read.',
  );

export const taskListToolInputSchema = taskListInputSchema.safeExtend({
  host: taskListHostArgumentSchema,
});
export type TaskListToolInput = z.infer<typeof taskListToolInputSchema>;

/** One host's part in an all-hosts `task_list` page. */
export const taskListHostReportSchema = z.strictObject({
  host: hostIdSchema,
  status: z.enum(['listed', 'unavailable']),
  activityUnavailable: activityUnavailableSchema,
  /** The tool error this host returned; set only when unavailable. */
  error: z
    .strictObject({
      kind: z.string().min(1).max(64),
      code: z.string().min(1).max(64),
      message: z.string().min(1).max(1024),
      retry: z.string().min(1).max(64),
      retryAfterSeconds: z.number().int().min(1).max(3600).optional(),
      // Copied from the host's error, which already bounds them.
      connectUrl: z.string().min(1).max(2048).optional(),
      lastSeenAt: z.string().min(1).max(64).optional(),
    })
    .optional(),
});
export type TaskListHostReport = z.infer<typeof taskListHostReportSchema>;

export const taskListToolResultSchema = z.strictObject({
  host: z.union([hostIdSchema, z.literal(TASK_LIST_ALL_HOSTS)]),
  items: z.array(hostTaskListItemSchema).max(50),
  nextCursor: uuidSchema.nullable(),
  /** Single-host results only; all-hosts pages report it per host. */
  activityUnavailable: activityUnavailableSchema,
  /** Set only for `host: "all"`: every host this page read or could not. */
  hosts: z.array(taskListHostReportSchema).max(TASK_LIST_MAX_HOSTS).optional(),
});
export type TaskListToolResult = z.infer<typeof taskListToolResultSchema>;

export const hostProjectGroupListInputSchema =
  projectGroupListInputSchema.safeExtend(hostInput);
export type HostProjectGroupListInput = z.infer<
  typeof hostProjectGroupListInputSchema
>;

export const hostProjectGroupListResultSchema =
  projectGroupListResultSchema.safeExtend({ host: hostIdSchema });
export type HostProjectGroupListResult = z.infer<
  typeof hostProjectGroupListResultSchema
>;

export const hostTaskGetInputSchema = taskGetInputSchema.safeExtend(hostInput);
export type HostTaskGetInput = z.infer<typeof hostTaskGetInputSchema>;

export const hostTaskGetResultSchema = taskGetResultSchema.safeExtend({
  host: hostIdSchema,
  task: hostTaskSummarySchema,
  chats: z.array(hostChatSummarySchema).max(50),
});
export type HostTaskGetResult = z.infer<typeof hostTaskGetResultSchema>;

export const hostTaskWaitInputSchema =
  taskWaitInputSchema.safeExtend(hostInput);
export type HostTaskWaitInput = z.infer<typeof hostTaskWaitInputSchema>;

export const hostTaskWaitResultSchema = taskWaitResultSchema.safeExtend({
  host: hostIdSchema,
  task: hostTaskSummarySchema,
});
export type HostTaskWaitResult = z.infer<typeof hostTaskWaitResultSchema>;

export const hostTaskHookListInputSchema =
  taskHookListInputSchema.safeExtend(hostInput);
export type HostTaskHookListInput = z.infer<typeof hostTaskHookListInputSchema>;

export const hostTaskHookListResultSchema = taskHookListResultSchema.safeExtend(
  {
    host: hostIdSchema,
    hooks: z.array(taskHookSummarySchema),
  },
);
export type HostTaskHookListResult = z.infer<
  typeof hostTaskHookListResultSchema
>;

export const hostTaskHookListResultSchemaForInput = (
  input: HostTaskHookListInput,
): typeof hostTaskHookListResultSchema =>
  hostTaskHookListResultSchema.superRefine((result, context) => {
    if (result.host !== input.host) {
      context.addIssue({
        code: 'custom',
        path: ['host'],
        message: 'result host must match the request',
      });
    }
  });

export const hostTaskHookPauseSetInputSchema =
  taskHookPauseSetInputSchema.safeExtend(hostInput);
export type HostTaskHookPauseSetInput = z.infer<
  typeof hostTaskHookPauseSetInputSchema
>;

export const hostTaskHookPauseSetResultSchema =
  taskHookPauseSetResultSchema.safeExtend({ host: hostIdSchema });
export type HostTaskHookPauseSetResult = z.infer<
  typeof hostTaskHookPauseSetResultSchema
>;

export const hostTaskHookPauseSetResultSchemaForInput = (
  input: HostTaskHookPauseSetInput,
): typeof hostTaskHookPauseSetResultSchema =>
  taskHookPauseSetResultSchemaForInput(input)
    .safeExtend({ host: hostIdSchema })
    .superRefine((result, context) => {
      if (result.host !== input.host) {
        context.addIssue({
          code: 'custom',
          path: ['host'],
          message: 'result host must match the request',
        });
      }
    });

export const hostTaskCreateInputSchema =
  taskCreateInputSchema.safeExtend(hostInput);
export type HostTaskCreateInput = z.infer<typeof hostTaskCreateInputSchema>;

export const hostTaskCreateResultSchema =
  taskCreateResultSchema.safeExtend(hostInput);
export type HostTaskCreateResult = z.infer<typeof hostTaskCreateResultSchema>;

export const hostTaskCreateResultSchemaForInput = (
  input: HostTaskCreateInput,
): typeof hostTaskCreateResultSchema =>
  taskCreateResultSchemaForInput(input)
    .safeExtend(hostInput)
    .superRefine((result, context) => {
      if (result.host !== input.host) {
        context.addIssue({
          code: 'custom',
          path: ['host'],
          message: 'result host must match the request',
        });
      }
    });

export const hostTaskUpdateInputSchema =
  taskUpdateInputSchema.safeExtend(hostInput);
export type HostTaskUpdateInput = z.infer<typeof hostTaskUpdateInputSchema>;

export const hostTaskUpdateResultSchema = taskUpdateResultSchema.safeExtend({
  host: hostIdSchema,
});
export type HostTaskUpdateResult = z.infer<typeof hostTaskUpdateResultSchema>;

export const hostTaskUpdateResultSchemaForInput = (
  input: HostTaskUpdateInput,
): typeof hostTaskUpdateResultSchema =>
  taskUpdateResultSchemaForInput(input)
    .safeExtend(hostInput)
    .superRefine((result, context) => {
      if (result.host !== input.host || result.task.host !== input.host) {
        context.addIssue({
          code: 'custom',
          path: ['host'],
          message: 'result host must match the request',
        });
      }
    });

export const hostTaskCreateRefListInputSchema =
  taskCreateRefListInputSchema.safeExtend(hostInput);
export type HostTaskCreateRefListInput = z.infer<
  typeof hostTaskCreateRefListInputSchema
>;

export const hostTaskCreateRefListResultSchema =
  taskCreateRefListResultSchema.safeExtend({ host: hostIdSchema });
export type HostTaskCreateRefListResult = z.infer<
  typeof hostTaskCreateRefListResultSchema
>;

export const hostTaskDeleteInputSchema =
  taskDeleteInputSchema.safeExtend(hostInput);
export type HostTaskDeleteInput = z.infer<typeof hostTaskDeleteInputSchema>;

export const hostTaskDeleteResultSchema =
  taskDeleteResultSchema.safeExtend(hostInput);
export type HostTaskDeleteResult = z.infer<typeof hostTaskDeleteResultSchema>;

export const hostTaskChatListInputSchema =
  taskChatListInputSchema.safeExtend(hostInput);
export type HostTaskChatListInput = z.infer<typeof hostTaskChatListInputSchema>;

export const hostTaskChatListResultSchema = taskChatListResultSchema.safeExtend(
  {
    host: hostIdSchema,
    items: z.array(hostChatSummarySchema).max(50),
  },
);
export type HostTaskChatListResult = z.infer<
  typeof hostTaskChatListResultSchema
>;

export const hostTaskChatPluginsListInputSchema =
  taskChatPluginsListInputSchema.safeExtend(hostInput);
export type HostTaskChatPluginsListInput = z.infer<
  typeof hostTaskChatPluginsListInputSchema
>;

export const hostTaskChatPluginsListResultSchema =
  taskChatPluginsListResultSchema.safeExtend({ host: hostIdSchema });
export type HostTaskChatPluginsListResult = z.infer<
  typeof hostTaskChatPluginsListResultSchema
>;

export const hostTaskChatGetInputSchema =
  taskChatGetInputSchema.safeExtend(hostInput);
export type HostTaskChatGetInput = z.infer<typeof hostTaskChatGetInputSchema>;

export const hostTaskChatGetResultSchema = taskChatGetResultSchema.safeExtend({
  host: hostIdSchema,
  chat: hostChatSummarySchema,
  queue: z.array(hostTaskQueueItemSchema).max(100),
});
export type HostTaskChatGetResult = z.infer<typeof hostTaskChatGetResultSchema>;

export const hostTaskChatCreateInputSchema =
  taskChatCreateInputSchema.safeExtend(hostInput);
export type HostTaskChatCreateInput = z.infer<
  typeof hostTaskChatCreateInputSchema
>;

export const hostTaskChatCreateResultSchema =
  taskChatCreateResultSchema.safeExtend(hostInput);
export type HostTaskChatCreateResult = z.infer<
  typeof hostTaskChatCreateResultSchema
>;

export const hostTaskChatUpdateInputSchema =
  taskChatUpdateInputSchema.safeExtend(hostInput);
export type HostTaskChatUpdateInput = z.infer<
  typeof hostTaskChatUpdateInputSchema
>;

export const hostTaskChatUpdateResultSchema =
  taskChatUpdateResultSchema.safeExtend({ host: hostIdSchema });
export type HostTaskChatUpdateResult = z.infer<
  typeof hostTaskChatUpdateResultSchema
>;

export const hostTaskChatUpdateResultSchemaForInput = (
  input: HostTaskChatUpdateInput,
): typeof hostTaskChatUpdateResultSchema =>
  taskChatUpdateResultSchemaForInput(input)
    .safeExtend(hostInput)
    .superRefine((result, context) => {
      if (result.host !== input.host || result.chat.host !== input.host) {
        context.addIssue({
          code: 'custom',
          path: ['host'],
          message: 'result host must match the request',
        });
      }
    });

export const hostTaskChatSendInputSchema =
  taskChatSendInputSchema.safeExtend(hostInput);
export type HostTaskChatSendInput = z.infer<typeof hostTaskChatSendInputSchema>;

export const hostTaskChatSendResultSchema =
  taskChatSendResultSchema.safeExtend(hostInput);
export type HostTaskChatSendResult = z.infer<
  typeof hostTaskChatSendResultSchema
>;

export const hostTaskChatQueueUpdateInputSchema =
  taskChatQueueUpdateInputSchema.safeExtend(hostInput);
export type HostTaskChatQueueUpdateInput = z.infer<
  typeof hostTaskChatQueueUpdateInputSchema
>;

export const hostTaskChatQueueUpdateResultSchema =
  taskChatQueueUpdateResultSchema.safeExtend(hostInput);
export type HostTaskChatQueueUpdateResult = z.infer<
  typeof hostTaskChatQueueUpdateResultSchema
>;

export const hostTaskChatMessagesInputSchema =
  taskChatMessagesInputSchema.safeExtend(hostInput);
export type HostTaskChatMessagesInput = z.infer<
  typeof hostTaskChatMessagesInputSchema
>;

export type HostTaskChatMessagesResult = z.infer<
  typeof hostTaskChatMessagesResultSchema
>;

export const hostTaskChatWaitInputSchema =
  taskChatWaitInputSchema.safeExtend(hostInput);
export type HostTaskChatWaitInput = z.infer<typeof hostTaskChatWaitInputSchema>;

export const hostTaskChatWaitResultSchema = taskChatWaitResultSchema.safeExtend(
  {
    host: hostIdSchema,
    chat: hostChatSummarySchema,
  },
);
export type HostTaskChatWaitResult = z.infer<
  typeof hostTaskChatWaitResultSchema
>;

export const hostTaskChatCancelInputSchema =
  taskChatCancelInputSchema.safeExtend(hostInput);
export type HostTaskChatCancelInput = z.infer<
  typeof hostTaskChatCancelInputSchema
>;

export const hostTaskChatCancelResultSchema =
  taskChatCancelResultSchema.safeExtend(hostInput);
export type HostTaskChatCancelResult = z.infer<
  typeof hostTaskChatCancelResultSchema
>;

export const hostTaskChatRespondInputSchema =
  taskChatRespondInputSchema.safeExtend(hostInput);
export type HostTaskChatRespondInput = z.infer<
  typeof hostTaskChatRespondInputSchema
>;

export const hostTaskChatRespondResultSchema =
  taskChatRespondResultSchema.safeExtend(hostInput);
export type HostTaskChatRespondResult = z.infer<
  typeof hostTaskChatRespondResultSchema
>;

export const hostTaskChatArchiveInputSchema =
  taskChatArchiveInputSchema.safeExtend(hostInput);
export type HostTaskChatArchiveInput = z.infer<
  typeof hostTaskChatArchiveInputSchema
>;

export const hostTaskChatArchiveResultSchema =
  taskChatArchiveResultSchema.safeExtend(hostInput);
export type HostTaskChatArchiveResult = z.infer<
  typeof hostTaskChatArchiveResultSchema
>;

export const hostTaskChatDeliverableListInputSchema =
  taskChatDeliverableListInputSchema.safeExtend(hostInput);
export type HostTaskChatDeliverableListInput = z.infer<
  typeof hostTaskChatDeliverableListInputSchema
>;

export const hostTaskChatDeliverableListResultSchema =
  existingDeliverablePageSchema;
export type HostTaskChatDeliverableListResult = z.infer<
  typeof hostTaskChatDeliverableListResultSchema
>;

export const hostTaskChatDeliverableGetInputSchema =
  taskChatDeliverableGetInputSchema.safeExtend(hostInput);
export type HostTaskChatDeliverableGetInput = z.infer<
  typeof hostTaskChatDeliverableGetInputSchema
>;

export const hostTaskChatDeliverableGetResultSchema =
  existingDeliverableGetResultSchema;
export type HostTaskChatDeliverableGetResult = z.infer<
  typeof hostTaskChatDeliverableGetResultSchema
>;

export const hostPlanListInputSchema =
  planListInputSchema.safeExtend(hostInput);
export type HostPlanListInput = z.infer<typeof hostPlanListInputSchema>;
export const hostPlanListResultSchema = existingPlanPageSchema;
export type HostPlanListResult = z.infer<typeof hostPlanListResultSchema>;

export const hostPlanGetInputSchema = planGetInputSchema.safeExtend(hostInput);
export type HostPlanGetInput = z.infer<typeof hostPlanGetInputSchema>;
export const hostPlanGetResultSchema = existingPlanGetResultSchema;
export type HostPlanGetResult = z.infer<typeof hostPlanGetResultSchema>;

// Cloud runs (CAN-6340) belong to an owner, not a project or task: the
// managed host takes neither and lists the owner `organizationId` names
// (Personal when omitted). A connected host still takes exactly one scope.
export const hostPipelineListInputSchema = z
  .strictObject({
    ...pipelineListInputSchema.shape,
    ...hostInput,
    organizationId: uuidSchema.optional(),
  })
  .refine(
    (input) => input.projectId === undefined || input.taskId === undefined,
    {
      path: ['taskId'],
      message: 'Provide at most one of projectId or taskId.',
    },
  );
export type HostPipelineListInput = z.infer<typeof hostPipelineListInputSchema>;
export const hostPipelineListResultSchema = existingPipelinePageSchema;
export type HostPipelineListResult = z.infer<
  typeof hostPipelineListResultSchema
>;

export const hostPipelineRunGetInputSchema =
  pipelineRunGetInputSchema.safeExtend(hostInput);
export type HostPipelineRunGetInput = z.infer<
  typeof hostPipelineRunGetInputSchema
>;
export const hostPipelineRunGetResultSchema =
  existingPipelineRunGetResultSchema;
export type HostPipelineRunGetResult = z.infer<
  typeof hostPipelineRunGetResultSchema
>;

const cloudRunInputsSchema = z
  .record(
    z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
    z.string().max(4000),
  )
  .refine((inputs) => Object.keys(inputs).length <= 32, {
    message: 'Provide at most 32 inputs.',
  });

/** A cloud run's start (CAN-6340): the managed host only. */
export const hostPipelineRunInputSchema = z.strictObject({
  ...hostInput,
  /** The run's owner; Personal when omitted. */
  organizationId: uuidSchema.optional(),
  pipelineId: z.string().min(1).max(512),
  inputs: cloudRunInputsSchema.optional(),
  idempotencyKey: taskChatCancelInputSchema.shape.idempotencyKey,
});
export type HostPipelineRunInput = z.infer<typeof hostPipelineRunInputSchema>;
export const hostPipelineRunResultSchema = z.strictObject({
  ...hostInput,
  run: existingPipelineRunSchema,
  /** Whether the run waits in the cloud admission queue or was admitted. */
  admission: z.enum(['waiting', 'admitted', 'released']),
  /** Why it waits, such as `admission_limit`; null when it doesn't. */
  statusReason: z.string().max(128).nullable(),
  /** The idempotency key started this run before; nothing new started. */
  replayed: z.boolean(),
});
export type HostPipelineRunResult = z.infer<typeof hostPipelineRunResultSchema>;

export const hostPipelineRunCancelInputSchema = z.strictObject({
  ...hostInput,
  runId: uuidSchema,
  idempotencyKey: taskChatCancelInputSchema.shape.idempotencyKey,
});
export type HostPipelineRunCancelInput = z.infer<
  typeof hostPipelineRunCancelInputSchema
>;
export const hostPipelineRunCancelResultSchema = z.strictObject({
  ...hostInput,
  run: existingPipelineRunSchema,
});
export type HostPipelineRunCancelResult = z.infer<
  typeof hostPipelineRunCancelResultSchema
>;

export const hostFileListInputSchema =
  fileListInputSchema.safeExtend(hostInput);
export type HostFileListInput = z.infer<typeof hostFileListInputSchema>;
export const hostFileListResultSchema = existingFilePageSchema;
export type HostFileListResult = z.infer<typeof hostFileListResultSchema>;

export const hostFileReadInputSchema =
  fileReadInputSchema.safeExtend(hostInput);
export type HostFileReadInput = z.infer<typeof hostFileReadInputSchema>;
export const hostFileReadResultSchema = existingFileReadResultSchema;
export type HostFileReadResult = z.infer<typeof hostFileReadResultSchema>;

export const hostTaskDiffGetInputSchema =
  taskDiffGetInputSchema.safeExtend(hostInput);
export type HostTaskDiffGetInput = z.infer<typeof hostTaskDiffGetInputSchema>;
export type HostTaskDiffGetResult = z.infer<typeof hostTaskDiffGetResultSchema>;

export const hostTaskPullRequestGetInputSchema =
  taskPullRequestGetInputSchema.safeExtend(hostInput);
export type HostTaskPullRequestGetInput = z.infer<
  typeof hostTaskPullRequestGetInputSchema
>;
export const hostTaskPullRequestGetResultSchema =
  existingPullRequestResultSchema;
export type HostTaskPullRequestGetResult = z.infer<
  typeof hostTaskPullRequestGetResultSchema
>;
