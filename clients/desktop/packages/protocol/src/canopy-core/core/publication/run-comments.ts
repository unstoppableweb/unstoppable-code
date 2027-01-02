import { z } from 'zod';

import {
  MAX_SHARED_RUN_COMMENT_ANCHOR_MESSAGE_ID_LENGTH,
  MAX_SHARED_RUN_COMMENT_BODY_LENGTH,
  MAX_SHARED_RUN_COMMENT_THREADS,
  MAX_SHARED_RUN_COMMENTS_PER_THREAD,
  RUN_SHARE_SCOPES,
} from '../../../runs';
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
  CanopyErrorKindSchema,
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
  CanopyRetryDirectiveSchema,
} from '../../errors';
import { PUBLICATION_GRANTS, PublicationSchema } from './operations';
import { PUBLICATION_SHARE_ERROR_CODES } from './plan-sharing';

const RevisionSchema = PublicationSchema.shape.revision;

export const PublicationCommentMarkSeenParamsSchema = z.strictObject({
  publicationId: PublicationSchema.shape.publicationId,
  throughRevision: RevisionSchema,
  externalId: z.string().min(1).max(512).optional(),
});
export type PublicationCommentMarkSeenParams = z.output<
  typeof PublicationCommentMarkSeenParamsSchema
>;

export const PublicationCommentMarkSeenResultSchema = z.strictObject({
  seenRevision: RevisionSchema,
  unreadCount: z.number().int().nonnegative(),
});

export const CORE_PUBLICATION_COMMENT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.publication.comment.markSeen': defineCanopyInstruction({
      plane: 'core',
      domain: 'publication',
      version: 1,
      placement: 'core-only',
      params: PublicationCommentMarkSeenParamsSchema,
      result: PublicationCommentMarkSeenResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum([PUBLICATION_SHARE_ERROR_CODES.NOT_FOUND]).optional(),
        retry: CanopyKeyedRetryDirectiveSchema,
      }),
      idempotency: 'keyed',
      requiredGrants: [PUBLICATION_GRANTS.write],
    }),
  });

const CommentBodySchema = z
  .string()
  .max(MAX_SHARED_RUN_COMMENT_BODY_LENGTH)
  .regex(/\S/)
  .describe(
    'A comment body with a non-whitespace character. Its 16,384 limit counts UTF-16 code units (JavaScript String.length), as the hosted route does, so a supplementary character such as an emoji counts twice.',
  );

const CommentAnchorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('run') }),
  z.strictObject({
    kind: z.literal('message'),
    messageId: z
      .string()
      .min(1)
      .max(MAX_SHARED_RUN_COMMENT_ANCHOR_MESSAGE_ID_LENGTH)
      .describe(
        'An opaque transcript message id. Its 512 limit counts UTF-16 code units (JavaScript String.length), as the hosted route does.',
      ),
  }),
]);

const ThreadStatusSchema = z.enum(['open', 'resolved']);

const ThreadIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9:_-]+$/);

const SharedRunCommentSchema = z.strictObject({
  id: z.string(),
  author: z.strictObject({
    userId: z.string(),
    displayName: z.string().nullable(),
    image: z.string().nullable(),
  }),
  body: z.string().max(MAX_SHARED_RUN_COMMENT_BODY_LENGTH),
  createdAt: z.string(),
});

export const SharedRunCommentThreadSchema = z.strictObject({
  id: ThreadIdSchema,
  status: ThreadStatusSchema,
  anchor: CommentAnchorSchema,
  anchorState: z.enum(['matched', 'orphaned']),
  anchorText: z.string().max(256).nullable(),
  createdAt: z.string(),
  comments: z
    .array(SharedRunCommentSchema)
    .max(MAX_SHARED_RUN_COMMENTS_PER_THREAD),
});

export const SharedRunCommentDetailSchema = z.object({
  messages: z.array(z.object({ messageId: z.string(), text: z.string() })),
  commentThreads: z.array(
    z.object({
      id: z.string(),
      status: z.enum(['open', 'resolved']),
      anchor: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('run') }),
        z.object({ kind: z.literal('message'), messageId: z.string() }),
      ]),
      anchorState: z.enum(['matched', 'orphaned']),
      createdAt: z.string(),
      comments: z.array(
        z.object({
          id: z.string(),
          author: z.object({
            userId: z.string(),
            displayName: z.string().nullable(),
            image: z.string().nullable(),
          }),
          body: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
  ),
  commentRevision: z.number(),
  viewerUserId: z.string().nullable(),
  author: z.object({ userId: z.string().nullable() }).optional(),
});
export type SharedRunCommentDetail = z.output<
  typeof SharedRunCommentDetailSchema
>;

export const SharedRunCommentStateSchema = z.strictObject({
  commentThreads: z
    .array(SharedRunCommentThreadSchema)
    .max(MAX_SHARED_RUN_COMMENT_THREADS),
  commentRevision: RevisionSchema,
  viewerUserId: z.string().nullable(),
});
export type SharedRunCommentState = z.output<
  typeof SharedRunCommentStateSchema
>;

const SlugSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

const ChatParams = {
  projectId: SlugSchema,
  worktreeId: SlugSchema,
  chatId: SlugSchema,
};

export const PublicationCommentListParamsSchema = z.strictObject(ChatParams);

export const PublicationCommentListResultSchema = z.strictObject({
  comments: SharedRunCommentStateSchema.nullable(),
  lastSeenCommentRevision: RevisionSchema,
});
export type PublicationCommentListResult = z.output<
  typeof PublicationCommentListResultSchema
>;

export const PublicationCommentCreateParamsSchema = z.strictObject({
  ...ChatParams,
  body: CommentBodySchema,
  anchor: CommentAnchorSchema.optional(),
});

export const PublicationCommentReplyParamsSchema = z.strictObject({
  ...ChatParams,
  threadId: ThreadIdSchema,
  body: CommentBodySchema,
});

export const PublicationCommentUpdateParamsSchema = z.strictObject({
  ...ChatParams,
  threadId: ThreadIdSchema,
  status: ThreadStatusSchema,
});

export const PublicationCommentMutationResultSchema = z.strictObject({
  comments: SharedRunCommentStateSchema,
});
export type PublicationCommentMutationResult = z.output<
  typeof PublicationCommentMutationResultSchema
>;

const comment = {
  plane: 'core',
  domain: 'publication',
  version: 1,
  placement: 'core-only',
} as const;

export const PUBLICATION_COMMENT_ERROR_CODES = {
  LIMIT_REACHED: 'core.publication.commentLimitReached',
  WRITE_CONTENDED: 'core.publication.commentWriteContended',
  SEND_UNCERTAIN: 'core.publication.commentSendUncertain',
} as const;

const codes = PUBLICATION_COMMENT_ERROR_CODES;
const ErrorBase = CanopyErrorPayloadSchema.pick({
  message: true,
  details: true,
});
const NEVER = z.strictObject({ kind: z.literal('never') });
const SAME_KEY = CanopyRetryDirectiveSchema.options[2];
const SAME_KEY_AFTER_DELAY = z.strictObject({
  kind: z.literal('same_idempotency_key'),
  delayMs: z.number().int().positive().max(86_400_000),
});

const CommentWriteErrorSchema = z.union([
  ErrorBase.extend({ kind: z.literal('unavailable'), retry: SAME_KEY }),
  ErrorBase.extend({
    kind: z.literal('unavailable'),
    code: z.literal(codes.SEND_UNCERTAIN),
    retry: NEVER,
  }),
  ErrorBase.extend({
    kind: z.literal('resource_exhausted'),
    code: z.literal(codes.LIMIT_REACHED),
    retry: NEVER,
  }),
  ErrorBase.extend({
    kind: z.literal('conflict'),
    code: z.literal(codes.WRITE_CONTENDED),
    retry: SAME_KEY_AFTER_DELAY,
  }),
  ErrorBase.extend({ kind: z.literal('conflict'), retry: NEVER }),
  ErrorBase.extend({
    kind: CanopyErrorKindSchema.exclude([
      'unavailable',
      'resource_exhausted',
      'conflict',
    ]),
    retry: CanopyKeyedRetryDirectiveSchema,
  }),
]);

export const CORE_PUBLICATION_COMMENT_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.publication.comment.list': defineCanopyQuery({
      ...comment,
      params: PublicationCommentListParamsSchema,
      result: PublicationCommentListResultSchema,
      error: CanopyErrorPayloadSchema.omit({ code: true }).extend({
        retry: CanopyQueryRetryDirectiveSchema,
      }),
      idempotency: 'inherent',
      requiredGrants: [PUBLICATION_GRANTS.read, 'core.workspace.read'],
    }),
  });

export const CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.publication.comment.create': defineCanopyInstruction({
      ...comment,
      params: PublicationCommentCreateParamsSchema,
      result: PublicationCommentMutationResultSchema,
      error: CommentWriteErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PUBLICATION_GRANTS.write, 'core.workspace.write'],
    }),
    'core.publication.comment.reply': defineCanopyInstruction({
      ...comment,
      params: PublicationCommentReplyParamsSchema,
      result: PublicationCommentMutationResultSchema,
      error: CommentWriteErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PUBLICATION_GRANTS.write, 'core.workspace.write'],
    }),
    'core.publication.comment.update': defineCanopyInstruction({
      ...comment,
      params: PublicationCommentUpdateParamsSchema,
      result: PublicationCommentMutationResultSchema,
      error: CommentWriteErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PUBLICATION_GRANTS.write, 'core.workspace.write'],
    }),
  });

const WatchErrorSchema = CanopyErrorPayloadSchema.omit({ code: true }).extend({
  retry: CanopyQueryRetryDirectiveSchema,
});

export const PublicationCommentWatchParamsSchema = z.strictObject({
  ...ChatParams,
  externalId: z.string().min(1).max(512),
});

export const PublicationCommentUnwatchParamsSchema = z.strictObject(ChatParams);

export const PublicationRunUnshareParamsSchema = z.strictObject(ChatParams);

export const PublicationRunUnshareResultSchema = z.strictObject({
  unshared: z.boolean(),
});
export type PublicationRunUnshareResult = z.output<
  typeof PublicationRunUnshareResultSchema
>;

export const PublicationRunShareParamsSchema = z.strictObject({
  ...ChatParams,
  shareScope: z.enum(RUN_SHARE_SCOPES),
  teamId: z.string().min(1).max(256).optional(),
  organizationId: z.string().min(1).max(256).optional(),
  selectedOrganizationId: z.string().min(1).max(256).nullable(),
  preserveExistingOwner: z.boolean().optional(),
});
export type PublicationRunShareParams = z.output<
  typeof PublicationRunShareParamsSchema
>;

const RetentionDaysSchema = z.number().int().min(1).max(365);
const OrganizationNamesSchema = z.array(z.string().max(256)).max(64);

export const PublicationRunShareResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('shared'),
    externalId: z.string().min(1).max(512),
  }),
  z.strictObject({
    status: z.literal('no-activity'),
    auditRetentionDays: RetentionDaysSchema,
  }),
  z.strictObject({
    status: z.enum(['blocked-by-org-policy', 'blocked-by-org-billing']),
    auditRetentionDays: RetentionDaysSchema,
    organizationNames: OrganizationNamesSchema,
  }),
]);
export type PublicationRunShareResult = z.output<
  typeof PublicationRunShareResultSchema
>;

export const PublicationRunShareFailureSchema = z.strictObject({
  writeSent: z.boolean(),
  cloud: z
    .strictObject({
      code: z.enum([
        'missing-api-key',
        'network-error',
        'http-error',
        'invalid-response',
        'unsupported-capability',
      ]),
      message: z.string().max(4_096),
      status: z.number().int().optional(),
      serverCode: z.string().max(256).optional(),
      serverReason: z.string().max(256).optional(),
      requestId: z.string().max(256).optional(),
      retryAfterMs: z.number().nonnegative().optional(),
      validated: z.boolean(),
    })
    .optional(),
});
export type PublicationRunShareFailure = z.output<
  typeof PublicationRunShareFailureSchema
>;

export const CORE_PUBLICATION_COMMENT_WATCH_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.publication.comment.watch': defineCanopyInstruction({
      ...comment,
      params: PublicationCommentWatchParamsSchema,
      result: z.strictObject({ watched: z.literal(true) }),
      error: WatchErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PUBLICATION_GRANTS.write],
    }),
    'core.publication.comment.unwatch': defineCanopyInstruction({
      ...comment,
      params: PublicationCommentUnwatchParamsSchema,
      result: z.strictObject({ removed: z.boolean() }),
      error: WatchErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PUBLICATION_GRANTS.write],
    }),
    'core.publication.comment.poll': defineCanopyInstruction({
      ...comment,
      params: z.strictObject({}),
      result: z.strictObject({ started: z.boolean() }),
      error: WatchErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PUBLICATION_GRANTS.write],
    }),
    'core.publication.run.share': defineCanopyInstruction({
      ...comment,
      params: PublicationRunShareParamsSchema,
      result: PublicationRunShareResultSchema,
      error: WatchErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PUBLICATION_GRANTS.write],
    }),
    'core.publication.run.unshare': defineCanopyInstruction({
      ...comment,
      params: PublicationRunUnshareParamsSchema,
      result: PublicationRunUnshareResultSchema,
      error: WatchErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PUBLICATION_GRANTS.write],
    }),
  });

const EventIdSchema = z.string().min(1).max(512);

export const PublicationCommentEventSchema = z.strictObject({
  projectId: EventIdSchema,
  worktreeId: EventIdSchema,
  chatId: EventIdSchema,
  externalId: EventIdSchema,
  commentRevision: RevisionSchema,
  lastSeenCommentRevision: RevisionSchema,
  unreadCommentCount: z.number().int().nonnegative(),
  ownCommentsOnly: z.boolean(),
});
export type PublicationCommentEvent = z.output<
  typeof PublicationCommentEventSchema
>;

export const CORE_PUBLICATION_COMMENT_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.publication.comment.events': defineCanopyStream({
      ...comment,
      params: z.strictObject({
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: PublicationCommentEventSchema,
      end: CanopyStreamEndSchema.extend({
        error: WatchErrorSchema.nullable(),
      }),
      error: WatchErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PUBLICATION_GRANTS.read],
    }),
  });
