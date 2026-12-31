import { z } from 'zod';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../shared';

const id = z.string().min(1).max(512);
const revision = z.number().int().nonnegative();

export const CoreChatTaskStateSchema = z.enum([
  'idle',
  'queued',
  'running',
  'awaiting_user',
  'completed',
  'failed',
  'archived',
]);

export const CORE_CHAT_TASK_LIST_MAX_WORKTREE_IDS = 100;

export const CoreChatTaskListParamsSchema = z.strictObject({
  scope: z.strictObject({
    workspaceId: id,
    worktreeIds: z
      .array(id)
      .min(1)
      .max(CORE_CHAT_TASK_LIST_MAX_WORKTREE_IDS)
      .optional(),
  }),
  pageSize: z.number().int().min(1).max(500).default(100).optional(),
  cursor: z.string().min(1).max(2048).optional(),
});

export const CoreChatTaskSchema = z.object({
  workspaceId: id,
  worktreeId: id,
  title: z.string(),
  state: CoreChatTaskStateSchema,
  updatedAt: z.iso.datetime({ offset: true }),
  revision,
});
export type CoreChatTask = z.output<typeof CoreChatTaskSchema>;

export const CoreChatTaskListResultSchema = z.object({
  items: z.array(CoreChatTaskSchema),
  nextCursor: z.string().min(1).max(2048).nullable(),
  recheckWorktreeIds: z.array(id).optional(),
  visibleWorktreeIds: z.array(id).optional(),
});

export const CoreChatTaskListErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(['core.chat.invalidState', 'core.chat.notFound']).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CoreChatTaskEventsParamsSchema = z.strictObject({
  scope: z.union([z.literal('all'), z.strictObject({ workspaceId: id })]),
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export const CoreChatTaskEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const CoreChatTaskEventsItemSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('task'),
    workspaceId: id,
    worktreeId: id,
    batchId: id,
  }),
  z.strictObject({ kind: z.literal('resync') }),
]);
export type CoreChatTaskEventsItem = z.output<
  typeof CoreChatTaskEventsItemSchema
>;

export const CoreChatTaskEventsErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(['core.chat.notFound', 'core.chat.snapshotRequired']).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CoreChatTaskEventsEndSchema = CanopyStreamEndSchema.extend({
  error: CoreChatTaskEventsErrorSchema.nullable(),
});

export const CORE_CHAT_TASK_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.chat.task.list': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatTaskListParamsSchema,
      result: CoreChatTaskListResultSchema,
      error: CoreChatTaskListErrorSchema,
    }),
  },
);

export const CORE_CHAT_TASK_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.chat.task.events': defineCanopyStream({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatTaskEventsParamsSchema,
      item: CoreChatTaskEventsItemSchema,
      end: CoreChatTaskEventsEndSchema,
      openResult: CoreChatTaskEventsOpenResultSchema,
      error: CoreChatTaskEventsErrorSchema,
    }),
  },
);
