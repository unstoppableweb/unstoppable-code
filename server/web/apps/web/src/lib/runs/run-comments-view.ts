import {
  SHARED_RUN_COMMENTS_VIEW,
  sharedRunCommentAnchorPreview,
  type SharedRunCommentsView,
  type SharedRunDetail,
} from '@canopy/protocol/runs';
import { RunParseError } from './run-errors';

export type RunReplyView = 'detail' | typeof SHARED_RUN_COMMENTS_VIEW;

export function parseRunReplyView(request: Request): RunReplyView {
  const views = new URL(request.url).searchParams.getAll('view');
  if (views.length === 0) return 'detail';
  if (views.length === 1 && views[0] === SHARED_RUN_COMMENTS_VIEW)
    return SHARED_RUN_COMMENTS_VIEW;
  throw new RunParseError(`view must be ${SHARED_RUN_COMMENTS_VIEW}`);
}

export function sharedRunCommentsView(
  detail: SharedRunDetail,
): SharedRunCommentsView {
  const anchored = new Set<string>();
  for (const thread of detail.commentThreads)
    if (thread.anchor.kind === 'message' && thread.anchorState === 'matched')
      anchored.add(thread.anchor.messageId);
  const messages: SharedRunCommentsView['messages'] = [];
  for (const message of detail.messages)
    if (anchored.delete(message.messageId))
      messages.push({
        messageId: message.messageId,
        text: sharedRunCommentAnchorPreview(message.text),
      });
  return {
    messages,
    commentThreads: detail.commentThreads,
    commentRevision: detail.commentRevision,
    viewerUserId: detail.viewerUserId,
    author: { userId: detail.author.userId },
  };
}

export function runReply(
  detail: SharedRunDetail,
  view: RunReplyView,
): SharedRunDetail | SharedRunCommentsView {
  return view === SHARED_RUN_COMMENTS_VIEW
    ? sharedRunCommentsView(detail)
    : detail;
}
