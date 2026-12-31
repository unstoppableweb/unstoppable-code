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

/**
 * The largest page `core.chat.conversation.page` answers, as UTF-8 JSON:
 * a page over the snapshot's 4 MiB cap is served at a smaller limit, and a
 * single message over it alone, up to this ceiling (CAN-6924).
 */
export const CORE_CHAT_CONVERSATION_PAGE_MAX_BYTES = 12 * 1024 * 1024;

/** The page size a read asks for, as REST's `limit` takes it. */
export const CORE_CHAT_CONVERSATION_PAGE_LIMIT_MAX = 100;

export const CoreChatConversationPageParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.extend({ workspaceId: id, worktreeId: id }),
  chatId: id,
  /** An older page's cursor, from the snapshot's or a page's `nextCursor`. */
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
  /**
   * Without a cursor, the v2 conversation snapshot
   * `GET /api/cloud/chats/:chatId/conversation` answers; with one, the older
   * history page it answers for that cursor. Each is the REST body for `limit`.
   */
  page: canopyJsonValueSchemaWithin(CORE_CHAT_CONVERSATION_PAGE_MAX_BYTES),
  /**
   * The page size served: the asked-for limit, halved until the page fits
   * the snapshot's cap, or 1 for a single message over it.
   */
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

// Served by the web core only (CAN-6924): the daemon and the desktop
// dispatcher do not register it, so they answer `capability_unavailable`.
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
