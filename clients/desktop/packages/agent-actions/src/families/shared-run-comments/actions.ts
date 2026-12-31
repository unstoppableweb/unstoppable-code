import { z } from 'zod';
import {
  PublicationCommentCreateParamsSchema,
  PublicationCommentReplyParamsSchema,
  PublicationCommentUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';

export const SHARED_RUN_COMMENT_ACTION_TYPES = [
  'shared_run.comment.list',
  'shared_run.comment.create',
  'shared_run.comment.reply',
  'shared_run.comment.update',
] as const;

// The operations' own field schemas, without the chat they name: the target
// is always the calling chat, from the trusted call scope.
const create = PublicationCommentCreateParamsSchema.shape;
const reply = PublicationCommentReplyParamsSchema.shape;
const update = PublicationCommentUpdateParamsSchema.shape;

export const sharedRunCommentActionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('shared_run.comment.list'),
    threadId: reply.threadId.optional(),
  }),
  z.strictObject({
    type: z.literal('shared_run.comment.create'),
    body: create.body,
    anchor: create.anchor,
  }),
  z.strictObject({
    type: z.literal('shared_run.comment.reply'),
    threadId: reply.threadId,
    body: reply.body,
  }),
  z.strictObject({
    type: z.literal('shared_run.comment.update'),
    threadId: update.threadId,
    status: update.status,
  }),
]);

export type SharedRunCommentAction = z.output<
  typeof sharedRunCommentActionSchema
>;
export type SharedRunCommentWrite = Exclude<
  SharedRunCommentAction,
  { type: 'shared_run.comment.list' }
>;
