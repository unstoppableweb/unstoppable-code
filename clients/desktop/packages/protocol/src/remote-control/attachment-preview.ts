import { z } from 'zod';

import {
  CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES,
  CORE_CHAT_ATTACHMENT_PREVIEW_MEDIA_TYPES,
  CORE_CHAT_ATTACHMENT_PREVIEW_PATH_MAX_LENGTH,
  type CoreChatAttachmentPreviewErrorCode,
} from '../canopy-core/core/chat/attachment-preview';

export const REMOTE_CONTROL_ATTACHMENT_PREVIEW_CHANNEL =
  'chat:read-attachment-preview';

const localId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

export const RemoteControlAttachmentPreviewRequestSchema = z.strictObject({
  projectId: localId,
  worktreeId: localId,
  chatId: localId,
  messageId: z.string().min(1).max(512),
  path: z
    .string()
    .min(1)
    .max(CORE_CHAT_ATTACHMENT_PREVIEW_PATH_MAX_LENGTH)
    .refine((value) => !value.includes('\0')),
});
export type RemoteControlAttachmentPreviewRequest = z.output<
  typeof RemoteControlAttachmentPreviewRequestSchema
>;

export const REMOTE_CONTROL_ATTACHMENT_PREVIEW_FAILURES = [
  'invalid-request',
  'not-attachment',
  'missing',
  'refused',
  'unsupported-type',
  'too-large',
  'unavailable',
] as const;
export type RemoteControlAttachmentPreviewFailure =
  (typeof REMOTE_CONTROL_ATTACHMENT_PREVIEW_FAILURES)[number];

export const RemoteControlAttachmentPreviewReplySchema = z.discriminatedUnion(
  'ok',
  [
    z.strictObject({
      ok: z.literal(true),
      mediaType: z.enum(CORE_CHAT_ATTACHMENT_PREVIEW_MEDIA_TYPES),
      data: z.string().min(1),
      byteLength: z
        .number()
        .int()
        .min(1)
        .max(CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES),
    }),
    z.strictObject({
      ok: z.literal(false),
      reason: z.enum(REMOTE_CONTROL_ATTACHMENT_PREVIEW_FAILURES),
    }),
  ],
);
export type RemoteControlAttachmentPreviewReply = z.output<
  typeof RemoteControlAttachmentPreviewReplySchema
>;

const FAILURE_BY_CODE: ReadonlyMap<
  string,
  RemoteControlAttachmentPreviewFailure
> = new Map<
  CoreChatAttachmentPreviewErrorCode,
  RemoteControlAttachmentPreviewFailure
>([
  ['core.chat.attachmentPreview.read.notAttachment', 'not-attachment'],
  ['core.chat.attachmentPreview.read.missing', 'missing'],
  ['core.chat.attachmentPreview.read.refused', 'refused'],
  ['core.chat.attachmentPreview.read.unsupportedType', 'unsupported-type'],
  ['core.chat.attachmentPreview.read.tooLarge', 'too-large'],
]);

export function attachmentPreviewFailure(payload: {
  readonly kind: string;
  readonly code?: string | undefined;
}): RemoteControlAttachmentPreviewFailure {
  if (payload.kind === 'invalid_argument') return 'invalid-request';
  return (
    (payload.code === undefined
      ? undefined
      : FAILURE_BY_CODE.get(payload.code)) ?? 'unavailable'
  );
}
