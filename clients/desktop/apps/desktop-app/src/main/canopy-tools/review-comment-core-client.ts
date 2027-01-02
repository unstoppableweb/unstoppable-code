import {
  readReviewThreads,
  replyToReviewThread,
  type CanopyToolCommentCaller,
  type ReviewThreadReply,
  type ReviewThreadsRead,
} from '@canopy/execution-engine/node/canopy-tools/comment-threads';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { activeAgentCoreOperations } from './active-agent-core-operations';

type ReviewDispatcher = Pick<DesktopCanopyDispatcher, 'query' | 'instruction'>;

const REVIEW_COMMENT_TOOLS_CALLER: CanopyToolCommentCaller = {
  principalId: 'desktop-review-comment-tools',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
};

export type ReadReviewCommentThreadResult = ReviewThreadsRead;

export function readReviewCommentThread(
  request: { projectId: string; worktreeId: string; threadId?: string },
  dispatcher: ReviewDispatcher = activeAgentCoreOperations('review'),
): Promise<ReadReviewCommentThreadResult> {
  return readReviewThreads(
    dispatcher,
    REVIEW_COMMENT_TOOLS_CALLER,
    request,
    request.threadId,
  );
}

export type ReplyToReviewCommentResult = ReviewThreadReply;

export function replyToReviewCommentThread(
  request: {
    projectId: string;
    worktreeId: string;
    threadId: string;
    body: string;
    resolve?: boolean;
  },
  dispatcher: ReviewDispatcher = activeAgentCoreOperations('review'),
): Promise<ReplyToReviewCommentResult> {
  return replyToReviewThread(dispatcher, REVIEW_COMMENT_TOOLS_CALLER, request);
}
