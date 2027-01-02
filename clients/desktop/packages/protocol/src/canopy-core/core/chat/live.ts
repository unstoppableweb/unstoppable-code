import { z } from 'zod';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../shared';

const id = z.string().min(1).max(512);
const offset = z.number().int().nonnegative();

export const CORE_CHAT_LIVE_EVENTS_SCHEMA_REVISION = 3;

export const CoreChatLiveEventsParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id, chatId: id }),
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  revision: z.union([z.literal(2), z.literal(3)]).optional(),
});

export const CoreChatLiveEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const CoreChatLiveEventsItemSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('turn'),
    chatId: id,
    turnId: id,
    promptMessageId: id.nullable(),
    text: z.string(),
    reasoning: z.string(),
    state: z.enum(['streaming', 'finished']),
    finishReason: z.string().min(1).max(64).optional(),
    messageId: id.optional(),
    startedAt: z.iso.datetime({ offset: true }).optional(),
  }),
  z.strictObject({
    kind: z.literal('append'),
    chatId: id,
    turnId: id,
    textOffset: offset,
    text: z.string(),
    reasoningOffset: offset,
    reasoning: z.string(),
  }),
  z.strictObject({ kind: z.literal('idle'), chatId: id }),
  z.strictObject({
    kind: z.literal('tool'),
    chatId: id,
    turnId: id,
    toolUseId: id,
    toolName: z.string().min(1).max(512),
    input: z.string(),
    textOffset: offset,
    result: z
      .strictObject({ output: z.string(), isError: z.boolean() })
      .optional(),
  }),
  z.strictObject({ kind: z.literal('files'), chatId: id }),
]);
export type CoreChatLiveEventsItem = z.output<
  typeof CoreChatLiveEventsItemSchema
>;

export const CoreChatLiveEventsErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(['core.chat.notFound']).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CoreChatLiveEventsEndSchema = CanopyStreamEndSchema.extend({
  error: CoreChatLiveEventsErrorSchema.nullable(),
});

export const CORE_CHAT_LIVE_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.chat.live.events': defineCanopyStream({
      plane: 'core',
      domain: 'chat',
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatLiveEventsParamsSchema,
      item: CoreChatLiveEventsItemSchema,
      end: CoreChatLiveEventsEndSchema,
      openResult: CoreChatLiveEventsOpenResultSchema,
      error: CoreChatLiveEventsErrorSchema,
    }),
  },
);
