import { z } from 'zod';

import {
  CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES,
  CORE_CHAT_ATTACHMENT_PREVIEW_MEDIA_TYPES,
  CORE_CHAT_ATTACHMENT_PREVIEW_PATH_MAX_LENGTH,
  type CoreChatAttachmentPreviewErrorCode,
} from '../canopy-core/core/chat/attachment-preview';

/**
 * A chat attachment's picture, read by a paired phone over the tunneled
 * `chat:read-attachment-preview` channel (PM 262, CAN-8364). The host serves
 * it from `core.chat.attachmentPreview.read`. Among the restricted controller
 * profiles only mobile has the channel (an ordinary desktop controller has
 * the whole tunnel). Eligible: a picture whose path the exact committed user
 * row of an already loaded live worktree chat lists, and whose file is, when
 * read, inside that worktree's attachments folder (path membership, not which
 * message imported it): not a link, at most 5 MiB, and a PNG, JPEG, GIF or
 * WebP picture by its signature. Bot, Orchestrator and Cowork Work Entry
 * scopes are refused. Anything else is refused or unavailable, and the phone
 * keeps showing the attachment chip.
 *
 * Unlike the general `file:read-preview`, which mobile controllers are
 * refused, nothing outside the chat's record can be named. Every request
 * completes with a typed {@link RemoteControlAttachmentPreviewReply}; no
 * error message, cause or host path crosses the wire.
 */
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
  /** One of the message's `attachmentPaths`, exactly as the transcript lists it. */
  path: z
    .string()
    .min(1)
    .max(CORE_CHAT_ATTACHMENT_PREVIEW_PATH_MAX_LENGTH)
    .refine((value) => !value.includes('\0')),
});
export type RemoteControlAttachmentPreviewRequest = z.output<
  typeof RemoteControlAttachmentPreviewRequestSchema
>;

/**
 * Why a preview was refused:
 * - `invalid-request`: the request failed its schema.
 * - `not-attachment`: the chat, the message or the path is not in this
 *   computer's record (one reason for all three).
 * - `missing`: the listed file is gone from a listed, proven attachments
 *   folder under a proven parent. A missing, unlisted or unproven folder or
 *   parent is `refused` instead, whether or not the file exists.
 * - `refused`: a Bot, Orchestrator or Cowork Work Entry scope; a listed path
 *   outside the worktree's attachments folder, in the shared Bot folder
 *   (the Orchestrator home's), or not one the scoped `file:read-content` reaches; a folder or
 *   parent that is missing, unlisted, a link or fails to resolve; a file that
 *   is a link, not a regular file, or changes between its check and its
 *   open; or a picture whose bytes hold a stored secret.
 * - `unsupported-type`: the file exists and is readable but is not a PNG,
 *   JPEG, GIF or WebP picture (by name, then by signature), or is empty.
 * - `too-large`: over 5 MiB.
 * - `unavailable`: anything else: the chat's scope is not loaded on this
 *   computer (or is draining), the message is not committed yet, the secret
 *   screen could not tell, the session ended, lost its pairing or is being
 *   unpaired, the controller already has reads in flight, or the read
 *   failed.
 */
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
      /** Base64 of the file's bytes as read, at the time of the read. */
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

/** The reply reason for a core read failure's payload. */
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
