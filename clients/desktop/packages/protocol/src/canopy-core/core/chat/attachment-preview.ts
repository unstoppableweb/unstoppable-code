import { z } from 'zod';

export * from './attachment-check';

import {
  CanopyWorkspaceScopeSchema,
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';

export const CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES = 5 * 1024 * 1024;

export const CORE_CHAT_ATTACHMENT_PREVIEW_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;
export type CoreChatAttachmentPreviewMediaType =
  (typeof CORE_CHAT_ATTACHMENT_PREVIEW_MEDIA_TYPES)[number];

export const CORE_CHAT_ATTACHMENT_PREVIEW_PATH_MAX_LENGTH = 4096;

const safeId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
const ordinal = z.number().int().nonnegative();

export const CoreChatAttachmentPreviewReadParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.safeExtend({
    workspaceId: safeId,
    worktreeId: safeId,
    chatId: safeId,
  }),
  messageId: z.string().min(1).max(512),
  path: z
    .string()
    .min(1)
    .max(CORE_CHAT_ATTACHMENT_PREVIEW_PATH_MAX_LENGTH)
    .refine((value) => !value.includes('\0'), {
      message: 'Attachment paths cannot contain NUL.',
    }),
});
export type CoreChatAttachmentPreviewReadParams = z.output<
  typeof CoreChatAttachmentPreviewReadParamsSchema
>;

const MAX_BASE64_LENGTH =
  Math.ceil(CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES / 3) * 4;

export const CoreChatAttachmentPreviewReadResultSchema = z.strictObject({
  mediaType: z.enum(CORE_CHAT_ATTACHMENT_PREVIEW_MEDIA_TYPES),
  data: z.string().min(1).max(MAX_BASE64_LENGTH),
  byteLength: ordinal.min(1).max(CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES),
});
export type CoreChatAttachmentPreviewReadResult = z.output<
  typeof CoreChatAttachmentPreviewReadResultSchema
>;

export const CORE_CHAT_ATTACHMENT_PREVIEW_ERROR_CODES = [
  'core.chat.attachmentPreview.read.notAttachment',
  'core.chat.attachmentPreview.read.missing',
  'core.chat.attachmentPreview.read.refused',
  'core.chat.attachmentPreview.read.unsupportedType',
  'core.chat.attachmentPreview.read.tooLarge',
] as const;
export type CoreChatAttachmentPreviewErrorCode =
  (typeof CORE_CHAT_ATTACHMENT_PREVIEW_ERROR_CODES)[number];

export const CoreChatAttachmentPreviewReadErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_CHAT_ATTACHMENT_PREVIEW_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });
