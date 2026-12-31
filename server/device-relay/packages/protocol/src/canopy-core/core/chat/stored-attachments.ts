import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';
import { CORE_CHAT_SCOPE_GRANTS } from './scope';

const id = z.string().min(1).max(512);

export const CORE_CHAT_STORED_ATTACHMENTS_MAX_MESSAGES = 500;

export const CoreChatStoredAttachmentSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(1_024)
    .regex(/^[^/\\]+$/, 'A stored attachment is named, never located.'),
  pathDigest: z.string().regex(/^[0-9a-f]{64}$/),
  folder: z.strictObject({ workspaceId: id, worktreeId: id }).optional(),
});
export type CoreChatStoredAttachment = z.output<
  typeof CoreChatStoredAttachmentSchema
>;

export const CoreChatStoredMentionSchema = z.strictObject({
  index: z.number().int().min(0),
  name: z
    .string()
    .min(1)
    .max(1_024)
    .regex(
      /^(?!\/|\\|[A-Za-z]:[\\/]|file:)/,
      'A stored mention is named, never located.',
    ),
  plugin: z
    .strictObject({
      marketplaceId: z.string().min(1).max(512),
      pluginName: z.string().min(1).max(512),
    })
    .optional(),
});
export type CoreChatStoredMention = z.output<
  typeof CoreChatStoredMentionSchema
>;

export const CoreChatStoredAttachmentsGetParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id, chatId: id }),
  messageIds: z.array(id).min(1).max(CORE_CHAT_STORED_ATTACHMENTS_MAX_MESSAGES),
  standaloneHistory: z.literal(true).optional(),
});
export type CoreChatStoredAttachmentsGetParams = z.output<
  typeof CoreChatStoredAttachmentsGetParamsSchema
>;

export const CoreChatStoredAttachmentsGetResultSchema = z.strictObject({
  messages: z
    .array(
      z.strictObject({
        messageId: id,
        attachments: z.array(CoreChatStoredAttachmentSchema),
        skipped: z.number().int().min(1).optional(),
        mentions: z.array(CoreChatStoredMentionSchema).min(1).optional(),
      }),
    )
    .max(CORE_CHAT_STORED_ATTACHMENTS_MAX_MESSAGES),
  unknownMessageIds: z.array(id).max(CORE_CHAT_STORED_ATTACHMENTS_MAX_MESSAGES),
});
export type CoreChatStoredAttachmentsGetResult = z.output<
  typeof CoreChatStoredAttachmentsGetResultSchema
>;

export const CORE_CHAT_STORED_ATTACHMENTS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.storedAttachments.get': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read', CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatStoredAttachmentsGetParamsSchema,
      result: CoreChatStoredAttachmentsGetResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(['core.chat.notFound']).optional(),
        retry: CanopyQueryRetryDirectiveSchema,
      }),
    }),
  });
