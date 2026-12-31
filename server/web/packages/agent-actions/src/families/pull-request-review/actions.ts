import { z } from 'zod';
import {
  REVIEW_PUBLISH_BODY_MAX_CHARS,
  REVIEW_PUBLISH_MAX_COMMENTS,
  REVIEW_PUBLISH_MAX_REPLIES,
  REVIEW_PUBLISH_PAYLOAD_MAX_BYTES,
  ReviewPublishInlineCommentSchema,
  ReviewPublishPullRequestSchema,
  ReviewPublishReplySchema,
  ReviewPublishReviewedHeadSchema,
  type ReviewPublishApprovalFacts,
  type ReviewPublishPayload,
} from '@canopy/protocol/canopy-core';

export const PULL_REQUEST_REVIEW_ACTION_TYPES = [
  'pull_request.review.publish',
] as const;

const PULL_REQUEST_URL =
  /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/;
const PULL_REQUEST_REF = /^([^/\s]+)\/([^/#\s]+)#(\d+)$/;

export const pullRequestReferenceSchema = z
  .string()
  .min(1)
  .max(2048)
  .transform((value, context) => {
    const match =
      PULL_REQUEST_URL.exec(value.trim()) ??
      PULL_REQUEST_REF.exec(value.trim());
    const parsed = ReviewPublishPullRequestSchema.safeParse(
      match === null
        ? null
        : { owner: match[1], repo: match[2], number: Number(match[3]) },
    );
    if (!parsed.success) {
      context.addIssue({
        code: 'custom',
        message:
          'pullRequest must be a GitHub pull request URL or owner/repository#number.',
      });
      return z.NEVER;
    }
    return parsed.data;
  });

export const pullRequestReviewActionSchema = z
  .strictObject({
    type: z.literal('pull_request.review.publish'),
    pullRequest: pullRequestReferenceSchema,
    body: z.string().min(1).max(REVIEW_PUBLISH_BODY_MAX_CHARS),
    comments: z
      .array(ReviewPublishInlineCommentSchema)
      .max(REVIEW_PUBLISH_MAX_COMMENTS)
      .default([]),
    replies: z
      .array(ReviewPublishReplySchema)
      .max(REVIEW_PUBLISH_MAX_REPLIES)
      .default([]),
    reviewedHead: ReviewPublishReviewedHeadSchema,
    reviewedUncommitted: z.boolean(),
    verdict: z.string().max(64),
    score: z.number().nullable(),
    complete: z.boolean(),
  })
  .refine(
    (action) =>
      new TextEncoder().encode(
        JSON.stringify({
          body: action.body,
          comments: action.comments,
          replies: action.replies,
        }),
      ).byteLength <= REVIEW_PUBLISH_PAYLOAD_MAX_BYTES,
    {
      message:
        'The review is too large to post: its body, comments and replies must fit in 512 KiB as JSON. Shorten it or drop comments.',
    },
  );

export type PullRequestReviewAction = z.output<
  typeof pullRequestReviewActionSchema
>;

export interface AgentReviewPublishRequest {
  pr: { owner: string; repo: string; number: number };
  reviewedHead: string;
  reviewedUncommitted: boolean;
  payload: ReviewPublishPayload;
  approvalFacts: ReviewPublishApprovalFacts;
}

export function reviewPublishRequestOf(
  action: PullRequestReviewAction,
): AgentReviewPublishRequest {
  return {
    pr: action.pullRequest,
    reviewedHead: action.reviewedHead,
    reviewedUncommitted: action.reviewedUncommitted,
    payload: {
      body: action.body,
      comments: action.comments,
      replies: action.replies,
    },
    approvalFacts: {
      verdict: action.verdict,
      score: action.score,
      complete: action.complete,
    },
  };
}
