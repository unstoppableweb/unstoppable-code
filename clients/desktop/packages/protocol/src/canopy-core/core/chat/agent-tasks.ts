import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';

const id = z.string().min(1).max(512);
const agentTaskId = z
  .string()
  .regex(
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
  );
const count = z.number().int().nonnegative();

export const CoreChatAgentTaskListParamsSchema = z.strictObject({
  chatId: id,
  kind: z.enum(['subagent', 'background_shell']).optional(),
  status: z.enum(['live', 'all']).optional(),
  taskIds: z.array(agentTaskId).max(100).optional(),
  cursor: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,1024}$/)
    .optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export type CoreChatAgentTaskListParams = z.output<
  typeof CoreChatAgentTaskListParamsSchema
>;

export const CoreChatAgentTaskListResultSchema = z.strictObject({
  tasks: z.array(CanopyJsonValueSchema),
  nextCursor: z.string().min(1).nullable(),
  snapshotId: z.string().min(1),
});

export const CoreChatAgentTaskTranscriptPageParamsSchema = z.strictObject({
  chatId: id,
  taskId: id,
  before: z.string().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export type CoreChatAgentTaskTranscriptPageParams = z.output<
  typeof CoreChatAgentTaskTranscriptPageParamsSchema
>;

export const CORE_CHAT_AGENT_TASK_TRANSCRIPT_PAGE_MAX_BYTES = 8 * 1024 * 1024;
const transcriptRow = canopyJsonValueSchemaWithin(
  CORE_CHAT_AGENT_TASK_TRANSCRIPT_PAGE_MAX_BYTES,
);

export const CoreChatAgentTaskTranscriptPageResultSchema = z.strictObject({
  task: CanopyJsonValueSchema,
  messages: z.array(transcriptRow),
  events: z.array(transcriptRow),
  before: z.string().min(1).nullable(),
});

export const CoreChatBackgroundWorkSchema = z.strictObject({
  liveTaskCount: count,
  capExpiresAt: z.string().min(1).nullable(),
  warnAt: z.string().min(1).nullable(),
  extendable: z.boolean(),
});
export type CoreChatBackgroundWork = z.output<
  typeof CoreChatBackgroundWorkSchema
>;

export const CoreChatWakeParkedSchema = z.strictObject({
  reason: z.string(),
  since: z.string(),
});

export const CoreChatAgentWorkGetParamsSchema = z.strictObject({
  chatId: id,
});

export const CoreChatAgentWorkGetResultSchema = z.strictObject({
  controls: z.strictObject({ stop: z.boolean(), stopAll: z.boolean() }),
  backgroundWork: CoreChatBackgroundWorkSchema.nullable(),
  wakeParked: CoreChatWakeParkedSchema.nullable(),
});

export const CoreChatAgentTaskStopParamsSchema = z.strictObject({
  chatId: id,
  taskId: id.regex(/\S/).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreChatAgentTaskStopParams = z.output<
  typeof CoreChatAgentTaskStopParamsSchema
>;

export const CoreChatAgentTaskStopResultSchema = z.union([
  z.strictObject({
    outcome: z.enum(['stopped', 'already-finished', 'session-ended']),
  }),
  z.strictObject({
    stopped: z.array(id),
    alreadyFinished: z.array(id),
    sessionEnded: z.boolean(),
  }),
]);

export const CoreChatBackgroundWorkExtendParamsSchema = z.strictObject({
  chatId: id,
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: id }),
});
export type CoreChatBackgroundWorkExtendParams = z.output<
  typeof CoreChatBackgroundWorkExtendParamsSchema
>;

export const CoreChatWakeResumeParamsSchema = z.strictObject({
  chatId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CoreChatWakeResumeResultSchema = z.strictObject({
  wakeParked: z.null(),
});

export const CoreChatAgentTaskRootsListParamsSchema = z.strictObject({
  worktreeId: id,
});

export const CoreChatAgentTaskRootSchema = z.strictObject({
  chatId: id,
  title: z.string().nullable(),
  closed: z.boolean(),
  subagentTotal: count,
  subagentLive: count,
  backgroundLive: count,
  lastActivityAt: z.string().min(1).nullable(),
});

export const CoreChatAgentTaskRootsListResultSchema = z.strictObject({
  roots: z.array(CoreChatAgentTaskRootSchema),
});

export const CoreChatAgentTaskErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.never().optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CoreChatAgentTaskStopErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z.enum(['core.chat.agentTask.notStoppable']).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  },
);

export const CoreChatBackgroundWorkExtendErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(['core.chat.backgroundWork.notExtendable']).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const CORE_CHAT_AGENT_TASK_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.chat.agentTask.list': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatAgentTaskListParamsSchema,
      result: CoreChatAgentTaskListResultSchema,
      error: CoreChatAgentTaskErrorSchema,
    }),
    'core.chat.agentTask.transcript.page': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatAgentTaskTranscriptPageParamsSchema,
      result: CoreChatAgentTaskTranscriptPageResultSchema,
      error: CoreChatAgentTaskErrorSchema,
    }),
    'core.chat.agentWork.get': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatAgentWorkGetParamsSchema,
      result: CoreChatAgentWorkGetResultSchema,
      error: CoreChatAgentTaskErrorSchema,
    }),
    'core.chat.agentTask.roots.list': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatAgentTaskRootsListParamsSchema,
      result: CoreChatAgentTaskRootsListResultSchema,
      error: CoreChatAgentTaskErrorSchema,
    }),
  },
);

export const CORE_CHAT_AGENT_TASK_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.agentTask.stop': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.write'],
      params: CoreChatAgentTaskStopParamsSchema,
      result: CoreChatAgentTaskStopResultSchema,
      error: CoreChatAgentTaskStopErrorSchema,
    }),
    'core.chat.backgroundWork.extend': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatBackgroundWorkExtendParamsSchema,
      result: CoreChatBackgroundWorkSchema,
      error: CoreChatBackgroundWorkExtendErrorSchema,
    }),
    'core.chat.wake.resume': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.write'],
      params: CoreChatWakeResumeParamsSchema,
      result: CoreChatWakeResumeResultSchema,
      error: CoreChatAgentTaskErrorSchema,
    }),
  });
