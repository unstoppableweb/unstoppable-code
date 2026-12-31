import { z } from 'zod';

import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

export const CORE_CHAT_TURN_AUTHORS_MAX_IDS = 50;

const ClientRequestIdSchema = z
  .string()
  .regex(
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/,
  );

export const CoreChatTurnAuthorsGetParamsSchema = z.strictObject({
  chatId: z.string().min(1).max(512),
  clientRequestIds: z
    .array(ClientRequestIdSchema)
    .min(1)
    .max(CORE_CHAT_TURN_AUTHORS_MAX_IDS),
});

export const CoreChatTurnAuthorSchema = z.strictObject({
  userId: z.string().min(1),
  name: z.string(),
  image: z.string().nullable(),
});
export type CoreChatTurnAuthor = z.output<typeof CoreChatTurnAuthorSchema>;

export const CoreChatTurnAuthorsGetResultSchema = z.strictObject({
  authors: z.record(ClientRequestIdSchema, CoreChatTurnAuthorSchema),
});

export const CoreChatTurnAuthorsGetErrorSchema = CanopyErrorPayloadSchema.omit({
  code: true,
}).extend({ retry: CanopyQueryRetryDirectiveSchema });

export const CORE_CHAT_TURN_AUTHOR_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.turn.authors.get': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatTurnAuthorsGetParamsSchema,
      result: CoreChatTurnAuthorsGetResultSchema,
      error: CoreChatTurnAuthorsGetErrorSchema,
    }),
  });
