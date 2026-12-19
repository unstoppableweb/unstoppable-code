import { z } from 'zod';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  LIVE_SHARE_HOST_ERROR_CODES,
  LiveShareViewerIdentitySchema,
} from '../liveShareHost/operations';
import { inherentOperationErrorSchema } from '../shared';

/**
 * Live share comments (CAN-10119, D8, D13, D25): what viewers of a shared
 * entry write in its chats. Viewers see them as ordinary chat bubbles;
 * internally they are comments, never chat messages. They live in a
 * core-owned store per chat on the owner's computer (`live_share_comments`),
 * never in the transcript, and never reach the agent on their own: the
 * owner's explicit Attach to prompt and Send is the only way in, through
 * `core.liveShareComment.owner.quote`, which wraps one comment as untrusted
 * data.
 *
 * Served by core-daemon. Two grants, both held only by the launching
 * desktop's proven peer: `transport` for a viewer's calls (each names the
 * relay's attestation and is admitted again against the host's grant list,
 * as `core.liveShareHost.*` does), and `owner` for the owner's own reads,
 * deletes and quotes.
 *
 * Room mode (CAN-10563) adds the owner's own room messages
 * (`owner.create`), stored beside viewers' and never sent to the agent, and
 * who is in which chat now: a viewer holds `viewer.here` open while it
 * shows a chat, and the owner reads `owner.here`.
 */

export const LIVE_SHARE_COMMENT_GRANTS = {
  owner: 'core.liveShareComment.owner',
  transport: 'core.liveShareComment.transport',
} as const;

/** The longest comment, in UTF-8 bytes (D13). */
export const LIVE_SHARE_COMMENT_MAX_BYTES = 16 * 1024;
/** Comments one viewer may create in a minute (D13). */
export const LIVE_SHARE_COMMENTS_PER_MINUTE = 30;
/** Comments one chat keeps; the oldest are never dropped, new ones refused. */
export const LIVE_SHARE_COMMENTS_PER_CHAT = 1_000;

export const LIVE_SHARE_COMMENT_ERROR_CODES = {
  /** The comment is longer than 16 KiB (D13). */
  tooLarge: 'core.liveShareComment.tooLarge',
  /** The viewer wrote more than 30 comments in a minute (D13). */
  rateLimited: 'core.liveShareComment.rateLimited',
  /** The chat holds the most comments it may. */
  chatFull: 'core.liveShareComment.chatFull',
  /** No such comment in this chat. */
  notFound: 'core.liveShareComment.notFound',
  /** A viewer may delete only their own comments. */
  notAuthor: 'core.liveShareComment.notAuthor',
  /** The chat isn't one the viewer can see in this share. */
  chatNotShared: 'core.liveShareComment.chatNotShared',
  storeUnavailable: 'core.liveShareComment.storeUnavailable',
  /** The owner wrote in an entry this computer doesn't share (CAN-10563). */
  notShared: 'core.liveShareComment.notShared',
} as const;

/**
 * The grant a room message the owner wrote is stored under (CAN-10563): no
 * web grant has this id, so the owner's messages keep the version 1 file
 * shape an earlier build still reads, and no viewer can delete one.
 */
export const LIVE_SHARE_OWNER_COMMENT_GRANT_ID =
  '00000000-0000-4000-8000-000000000000';
/** The account an owner's room message is stored under. */
export const LIVE_SHARE_OWNER_COMMENT_USER_ID = 'live-share-owner';

const entityId = z.string().min(1).max(256);
const isoInstant = z.iso.datetime({ offset: true });

/** Deleted comment ids a chat's file remembers; the oldest go first. */
export const LIVE_SHARE_COMMENT_DELETED_IDS_KEPT = 5_000;

/** One comment as the host's store keeps it, author's grant included. */
export const LiveShareStoredCommentSchema = z.strictObject({
  commentId: z.uuid(),
  grantId: z.uuid(),
  userId: z.string().min(1).max(256),
  authorName: z.string().min(1).max(256),
  anchorMessageId: entityId.nullable(),
  body: z.string().min(1).max(LIVE_SHARE_COMMENT_MAX_BYTES),
  createdAt: isoInstant,
});
export type LiveShareStoredComment = z.output<
  typeof LiveShareStoredCommentSchema
>;

/**
 * The host's `live_share_comments` file for one chat, version 1. A deleted
 * comment's text leaves the file; its id stays in `deletedIds`.
 */
export const LiveShareCommentsFileSchema = z.strictObject({
  version: z.literal(1),
  projectId: entityId,
  entryId: entityId,
  chatId: entityId,
  comments: z
    .array(LiveShareStoredCommentSchema)
    .max(LIVE_SHARE_COMMENTS_PER_CHAT),
  deletedIds: z.array(z.uuid()).max(LIVE_SHARE_COMMENT_DELETED_IDS_KEPT),
});
export type LiveShareCommentsFile = z.output<
  typeof LiveShareCommentsFileSchema
>;

/**
 * One comment as a caller receives it. `authorName` is the email the owner
 * entered for the author's grant, recorded when the comment was written, so
 * it can't be chosen by the viewer and stays after they are removed (D8).
 * `own` is the caller's own comment; another viewer's grant is never named.
 */
export const LiveShareCommentSchema = z.strictObject({
  commentId: z.uuid(),
  chatId: entityId,
  /** The message it replies to, or null for a chat-level comment. */
  anchorMessageId: entityId.nullable(),
  authorName: z.string().min(1).max(256),
  /** The author no longer has access to the share (D8). */
  authorRemoved: z.boolean(),
  own: z.boolean(),
  body: z.string().min(1).max(LIVE_SHARE_COMMENT_MAX_BYTES),
  createdAt: isoInstant,
  /**
   * The owner wrote it, in room mode (CAN-10563). Sent only to the owner and
   * to viewers whose hello asked for room mode: an earlier viewer's strict
   * schema would refuse it, so it reads the owner's messages as ordinary
   * ones under the owner's name.
   */
  byOwner: z.literal(true).optional(),
});
export type LiveShareComment = z.output<typeof LiveShareCommentSchema>;

export const LiveShareCommentChangeSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('comment.created'),
    comment: LiveShareCommentSchema,
  }),
  z.strictObject({
    type: z.literal('comment.deleted'),
    chatId: entityId,
    commentId: z.uuid(),
  }),
]);
export type LiveShareCommentChange = z.output<
  typeof LiveShareCommentChangeSchema
>;

const viewer = LiveShareViewerIdentitySchema;
const ownerChat = {
  projectId: entityId,
  entryId: entityId,
  chatId: entityId,
};

/** A control character other than tab and line breaks. */
function hasControlCharacter(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0x7f
    )
      return true;
  }
  return false;
}

export const LiveShareCommentCreateParamsSchema = z.strictObject({
  viewer,
  chatId: entityId,
  /** Chosen by the viewer, so a retried create writes one comment. */
  commentId: z.uuid(),
  /**
   * Stored as written, never trimmed. Not blank, and no control characters
   * but tab and line breaks, which a JSON file would store six bytes each.
   */
  body: z
    .string()
    .min(1)
    .max(LIVE_SHARE_COMMENT_MAX_BYTES)
    .refine((body) => body.trim().length > 0, 'A message is not blank.')
    .refine(
      (body) => !hasControlCharacter(body),
      'A message has no control characters.',
    ),
  anchorMessageId: entityId.nullable().optional(),
});

/** The owner's own room message (CAN-10563). */
export const LiveShareOwnerCommentCreateParamsSchema = z.strictObject({
  ...ownerChat,
  commentId: z.uuid(),
  body: LiveShareCommentCreateParamsSchema.shape.body,
  /**
   * The owner's name as the owner's computer shows it, recorded with the
   * message so a viewer on an earlier version reads it as the author.
   */
  authorName: z.string().trim().min(1).max(256),
});

/**
 * Who is in which of the entry's chats now (CAN-10563): one row per viewer
 * stream open on a chat. `viewerId` is the person's grant, which only the
 * owner sees.
 */
export const LiveShareOwnerHereSchema = z.strictObject({
  people: z
    .array(z.strictObject({ viewerId: z.uuid(), chatId: entityId }))
    .max(256),
});
export type LiveShareOwnerHere = z.output<typeof LiveShareOwnerHereSchema>;

/**
 * Who else is in the viewer's chat now (CAN-10563), by the person keys the
 * hello names people by (`liveSharePersonKey`), never by grant or email.
 * The viewer itself isn't listed.
 */
export const LiveShareViewerHereItemSchema = z.strictObject({
  occurredAt: isoInstant,
  chatId: entityId,
  people: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(256),
});
export type LiveShareViewerHereItem = z.output<
  typeof LiveShareViewerHereItemSchema
>;

const viewerErrors = inherentOperationErrorSchema([
  LIVE_SHARE_HOST_ERROR_CODES.notAdmitted,
  LIVE_SHARE_HOST_ERROR_CODES.storeUnavailable,
  LIVE_SHARE_COMMENT_ERROR_CODES.chatNotShared,
  LIVE_SHARE_COMMENT_ERROR_CODES.storeUnavailable,
]);
const createErrors = inherentOperationErrorSchema([
  LIVE_SHARE_HOST_ERROR_CODES.notAdmitted,
  LIVE_SHARE_HOST_ERROR_CODES.storeUnavailable,
  LIVE_SHARE_COMMENT_ERROR_CODES.tooLarge,
  LIVE_SHARE_COMMENT_ERROR_CODES.rateLimited,
  LIVE_SHARE_COMMENT_ERROR_CODES.chatFull,
  LIVE_SHARE_COMMENT_ERROR_CODES.chatNotShared,
  LIVE_SHARE_COMMENT_ERROR_CODES.storeUnavailable,
]);
const deleteErrors = inherentOperationErrorSchema([
  LIVE_SHARE_HOST_ERROR_CODES.notAdmitted,
  LIVE_SHARE_HOST_ERROR_CODES.storeUnavailable,
  LIVE_SHARE_COMMENT_ERROR_CODES.notAuthor,
  LIVE_SHARE_COMMENT_ERROR_CODES.storeUnavailable,
]);
const ownerErrors = inherentOperationErrorSchema([
  LIVE_SHARE_COMMENT_ERROR_CODES.notFound,
  LIVE_SHARE_COMMENT_ERROR_CODES.storeUnavailable,
]);
const ownerCreateErrors = inherentOperationErrorSchema([
  LIVE_SHARE_COMMENT_ERROR_CODES.tooLarge,
  LIVE_SHARE_COMMENT_ERROR_CODES.rateLimited,
  LIVE_SHARE_COMMENT_ERROR_CODES.chatFull,
  LIVE_SHARE_COMMENT_ERROR_CODES.notFound,
  LIVE_SHARE_COMMENT_ERROR_CODES.notShared,
  LIVE_SHARE_COMMENT_ERROR_CODES.storeUnavailable,
]);
const ownerHereErrors = inherentOperationErrorSchema([
  LIVE_SHARE_HOST_ERROR_CODES.storeUnavailable,
]);

export const CORE_LIVE_SHARE_COMMENT_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.liveShareComment.viewer.list': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareComment',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareComment.transport'],
      params: z.strictObject({ viewer, chatId: entityId }),
      result: z.strictObject({ comments: z.array(LiveShareCommentSchema) }),
      error: viewerErrors,
    }),
    'core.liveShareComment.owner.list': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareComment',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareComment.owner'],
      params: z.strictObject(ownerChat),
      result: z.strictObject({ comments: z.array(LiveShareCommentSchema) }),
      error: ownerErrors,
    }),
    /**
     * One comment as the untrusted, attributed block the owner's Send adds
     * to its turn (P6): the body JSON-encoded, the author named, and a
     * notice to treat it as data. Only the owner's send path calls it, with
     * the comment id the owner attached; no caller supplies quote text. An
     * owner's own room message (CAN-10563) comes back as their own words.
     */
    'core.liveShareComment.owner.quote': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareComment',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareComment.owner'],
      params: z.strictObject({ ...ownerChat, commentId: z.uuid() }),
      result: z.strictObject({
        commentId: z.uuid(),
        authorName: z.string().min(1).max(256),
        text: z.string().min(1),
        /**
         * The message's own length in UTF-8 bytes, for the attached room
         * messages' budget (CAN-10563).
         */
        bodyBytes: z.number().int().min(0).optional(),
        /** The owner wrote it: `text` reads as the owner's own request. */
        byOwner: z.literal(true).optional(),
      }),
      error: ownerErrors,
    }),
    /**
     * Who is in which of the entry's chats now (CAN-10563), for the owner's
     * composer: room mode while someone is in the chat it shows.
     */
    'core.liveShareComment.owner.here': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareComment',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareComment.owner'],
      params: z.strictObject({ projectId: entityId, entryId: entityId }),
      result: LiveShareOwnerHereSchema,
      error: ownerHereErrors,
    }),
  });

export const CORE_LIVE_SHARE_COMMENT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.liveShareComment.viewer.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareComment',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareComment.transport'],
      params: LiveShareCommentCreateParamsSchema,
      result: z.strictObject({ comment: LiveShareCommentSchema }),
      error: createErrors,
    }),
    'core.liveShareComment.viewer.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareComment',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareComment.transport'],
      params: z.strictObject({ viewer, chatId: entityId, commentId: z.uuid() }),
      result: z.strictObject({ deleted: z.boolean() }),
      error: deleteErrors,
    }),
    'core.liveShareComment.owner.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareComment',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareComment.owner'],
      params: z.strictObject({ ...ownerChat, commentId: z.uuid() }),
      result: z.strictObject({ deleted: z.boolean() }),
      error: ownerErrors,
    }),
    /**
     * The owner's own room message (CAN-10563): everyone in the chat sees
     * it, and it never starts a turn or reaches the agent. Only the owner's
     * computer holds the grant; no viewer, agent or automation can write as
     * the owner.
     */
    'core.liveShareComment.owner.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareComment',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareComment.owner'],
      params: LiveShareOwnerCommentCreateParamsSchema,
      result: z.strictObject({ comment: LiveShareCommentSchema }),
      error: ownerCreateErrors,
    }),
  });

export const CORE_LIVE_SHARE_COMMENT_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    /** New and deleted comments in every chat of the viewer's share. */
    'core.liveShareComment.viewer.events': defineCanopyStream({
      plane: 'core',
      domain: 'liveShareComment',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareComment.transport'],
      params: z.strictObject({
        viewer,
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: z.strictObject({
        occurredAt: isoInstant,
        change: LiveShareCommentChangeSchema,
      }),
      end: CanopyStreamEndSchema.extend({ error: viewerErrors.nullable() }),
      error: viewerErrors,
    }),
    /**
     * Held open while the viewer shows one chat (CAN-10563): while it is
     * open, the viewer is in that chat. Each item says who else is in it.
     */
    'core.liveShareComment.viewer.here': defineCanopyStream({
      plane: 'core',
      domain: 'liveShareComment',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareComment.transport'],
      params: z.strictObject({
        viewer,
        chatId: entityId,
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: LiveShareViewerHereItemSchema,
      end: CanopyStreamEndSchema.extend({ error: viewerErrors.nullable() }),
      error: viewerErrors,
    }),
  });
