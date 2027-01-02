import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { CORE_CHAT_SCOPE_GRANTS } from './scope';

const id = z.string().min(1).max(512);

export const CORE_CHAT_COPY_SOURCES_MAX = 4_096;

export const CoreChatCopySourcesSchema = z.strictObject({
  createdAt: z.string().max(64),
  chatIds: z.array(id).max(CORE_CHAT_COPY_SOURCES_MAX),
  incomplete: z.literal(true).optional(),
  ownSessionId: id.optional(),
});
export type CoreChatCopySources = z.output<typeof CoreChatCopySourcesSchema>;

export const CoreChatCopySourcesGetParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: id, worktreeId: id }),
  chatId: id,
});

export const CoreChatCopySourcesGetResultSchema = z.strictObject({
  chat: CoreChatCopySourcesSchema.nullable(),
});

export const CORE_CHAT_COPY_SOURCES_ERROR_CODES = [
  'core.chat.notFound',
  'core.chat.copySources.damaged',
] as const;

export const CORE_CHAT_COPY_SOURCES_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.copySources.get': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read', CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatCopySourcesGetParamsSchema,
      result: CoreChatCopySourcesGetResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(CORE_CHAT_COPY_SOURCES_ERROR_CODES).optional(),
        retry: CanopyQueryRetryDirectiveSchema,
      }),
    }),
  });
