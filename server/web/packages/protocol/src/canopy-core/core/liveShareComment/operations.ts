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

export const LIVE_SHARE_COMMENT_GRANTS = {
  owner: 'core.liveShareComment.owner',
  transport: 'core.liveShareComment.transport',
} as const;

export const LIVE_SHARE_COMMENT_MAX_BYTES = 16 * 1024;
export const LIVE_SHARE_COMMENTS_PER_MINUTE = 30;
export const LIVE_SHARE_COMMENTS_PER_CHAT = 1_000;

export const LIVE_SHARE_COMMENT_ERROR_CODES = {
  tooLarge: 'core.liveShareComment.tooLarge',
  rateLimited: 'core.liveShareComment.rateLimited',
  chatFull: 'core.liveShareComment.chatFull',
  notFound: 'core.liveShareComment.notFound',
  notAuthor: 'core.liveShareComment.notAuthor',
  chatNotShared: 'core.liveShareComment.chatNotShared',
  storeUnavailable: 'core.liveShareComment.storeUnavailable',
  notShared: 'core.liveShareComment.notShared',
} as const;

export const LIVE_SHARE_OWNER_COMMENT_GRANT_ID =
  '00000000-0000-4000-8000-000000000000';
export const LIVE_SHARE_OWNER_COMMENT_USER_ID = 'live-share-owner';

const entityId = z.string().min(1).max(256);
const isoInstant = z.iso.datetime({ offset: true });

export const LIVE_SHARE_COMMENT_DELETED_IDS_KEPT = 5_000;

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

export const LiveShareCommentSchema = z.strictObject({
  commentId: z.uuid(),
  chatId: entityId,
  anchorMessageId: entityId.nullable(),
  authorName: z.string().min(1).max(256),
  authorRemoved: z.boolean(),
  own: z.boolean(),
  body: z.string().min(1).max(LIVE_SHARE_COMMENT_MAX_BYTES),
  createdAt: isoInstant,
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
  commentId: z.uuid(),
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

export const LiveShareOwnerCommentCreateParamsSchema = z.strictObject({
  ...ownerChat,
  commentId: z.uuid(),
  body: LiveShareCommentCreateParamsSchema.shape.body,
  authorName: z.string().trim().min(1).max(256),
});

export const LiveShareOwnerHereSchema = z.strictObject({
  people: z
    .array(z.strictObject({ viewerId: z.uuid(), chatId: entityId }))
    .max(256),
});
export type LiveShareOwnerHere = z.output<typeof LiveShareOwnerHereSchema>;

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
        bodyBytes: z.number().int().min(0).optional(),
        byOwner: z.literal(true).optional(),
      }),
      error: ownerErrors,
    }),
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
