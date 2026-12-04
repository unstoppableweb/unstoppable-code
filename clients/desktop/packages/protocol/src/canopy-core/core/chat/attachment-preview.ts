import { z } from 'zod';

import {
  CanopyWorkspaceScopeSchema,
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';

/**
 * The largest attachment picture the read returns: the desktop's own
 * `file:read-preview` image limit, so a phone shows what the desktop shows.
 */
export const CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES = 5 * 1024 * 1024;

/**
 * The raster types the read returns: the pictures both the Flutter and the
 * native phone apps decode. The type comes from the file's own signature,
 * never from its name.
 */
export const CORE_CHAT_ATTACHMENT_PREVIEW_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;
export type CoreChatAttachmentPreviewMediaType =
  (typeof CORE_CHAT_ATTACHMENT_PREVIEW_MEDIA_TYPES)[number];

/** The longest attachment path a request may name. */
export const CORE_CHAT_ATTACHMENT_PREVIEW_PATH_MAX_LENGTH = 4096;

const safeId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
const ordinal = z.number().int().nonnegative();

/**
 * One picture a live chat's message carries. `path` selects an entry of that
 * message's stored `attachmentPaths`; it is matched byte for byte against the
 * record and never resolved on its own, so a path the message does not list
 * is refused before any file is touched.
 */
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
  /** Base64 of the file's bytes as read, at the time of the read. */
  data: z.string().min(1).max(MAX_BASE64_LENGTH),
  byteLength: ordinal.min(1).max(CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES),
});
export type CoreChatAttachmentPreviewReadResult = z.output<
  typeof CoreChatAttachmentPreviewReadResultSchema
>;

/**
 * Typed refusals. `notAttachment`: the chat, the message or the path is not
 * one this computer's record lists (one code for all three, so the read is no
 * oracle for other chats). `missing`: the listed file is gone under a listed,
 * proven folder and parent (a missing or unlisted folder or parent is
 * `refused`). `refused`: a scope with no preview folder, a path or parent
 * outside or unproven, a link, not a regular file, a file changed between
 * check and open, or a picture holding a stored secret. `unsupportedType`:
 * an existing file that is not a PNG, JPEG, GIF or WebP picture by its
 * signature, or is empty. `tooLarge`: over the byte limit.
 */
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
