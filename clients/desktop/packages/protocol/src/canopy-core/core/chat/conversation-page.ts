import { z } from 'zod';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
  CanopyWorkspaceScopeSchema,
} from '../shared';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { canopyJsonValueSchemaWithin } from '../../errors';

const id = z.string().min(1).max(512);

export const CORE_CHAT_CONVERSATION_PAGE_MAX_BYTES = 12 * 1024 * 1024;

export const CORE_CHAT_CONVERSATION_PAGE_LIMIT_MAX = 100;

export const CoreChatConversationPageParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.extend({ workspaceId: id, worktreeId: id }),
  chatId: id,
  cursor: z.string().min(1).max(2048).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(CORE_CHAT_CONVERSATION_PAGE_LIMIT_MAX)
    .optional(),
});
export type CoreChatConversationPageParams = z.output<
  typeof CoreChatConversationPageParamsSchema
>;

export const CoreChatConversationPageResultSchema = z.strictObject({
  page: canopyJsonValueSchemaWithin(CORE_CHAT_CONVERSATION_PAGE_MAX_BYTES),
  limit: z.number().int().min(1).max(CORE_CHAT_CONVERSATION_PAGE_LIMIT_MAX),
});
export type CoreChatConversationPageResult = z.output<
  typeof CoreChatConversationPageResultSchema
>;

export const CoreChatConversationPageErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.chat.conversation.page.notFound',
        'core.chat.conversation.page.tooLarge',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CORE_CHAT_CONVERSATION_PAGE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.conversation.page': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
      params: CoreChatConversationPageParamsSchema,
      result: CoreChatConversationPageResultSchema,
      error: CoreChatConversationPageErrorSchema,
    }),
  });
