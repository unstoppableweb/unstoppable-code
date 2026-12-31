import { z } from 'zod';

import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../shared';
import { CORE_CHAT_SCOPE_GRANTS } from './scope';

const safeId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

export const CORE_CHAT_ATTACHMENT_ID_MAX_LENGTH = 255;

function isOneFileName(value: string): boolean {
  return (
    value.trim() !== '' &&
    value !== '.' &&
    value !== '..' &&
    !/[/\\]/.test(value) &&
    !value.includes('\0') &&
    !/^[A-Za-z]:/.test(value)
  );
}

export const CoreChatAttachmentCheckParamsSchema = z.strictObject({
  scope: z.strictObject({
    workspaceId: safeId,
    worktreeId: safeId,
    chatId: safeId,
  }),
  attachmentId: z
    .string()
    .min(1)
    .max(CORE_CHAT_ATTACHMENT_ID_MAX_LENGTH)
    .refine(isOneFileName, { message: 'An attachment ID is one file name.' }),
});
export type CoreChatAttachmentCheckParams = z.output<
  typeof CoreChatAttachmentCheckParamsSchema
>;

export const CoreChatAttachmentCheckResultSchema = z.strictObject({
  attached: z.boolean(),
});
export type CoreChatAttachmentCheckResult = z.output<
  typeof CoreChatAttachmentCheckResultSchema
>;

export const CORE_CHAT_ATTACHMENT_CHECK_NOT_FOUND =
  'core.chat.attachment.check.notFound';

export const CoreChatAttachmentCheckErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum([CORE_CHAT_ATTACHMENT_CHECK_NOT_FOUND]).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CORE_CHAT_ATTACHMENT_CHECK_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.chat.attachment.check': defineCanopyQuery({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read', CORE_CHAT_SCOPE_GRANTS.host],
      params: CoreChatAttachmentCheckParamsSchema,
      result: CoreChatAttachmentCheckResultSchema,
      error: CoreChatAttachmentCheckErrorSchema,
    }),
  });
