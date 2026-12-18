// ---------------------------------------------------------------------------
// The comments-only answer of the run read and comment write routes
// (CAN-10309). A route asked for `?view=comments` answers only the run's
// comment state, never its diff, transcript, plans or rollup, so a comment
// write on a big run still answers within a capped client's limit. Without the
// query the routes answer the whole detail, as every existing caller expects.
// ---------------------------------------------------------------------------

import {
  SHARED_RUN_COMMENTS_VIEW,
  sharedRunCommentAnchorPreview,
  type SharedRunCommentsView,
  type SharedRunDetail,
} from '@canopy/protocol/runs';
import { RunParseError } from './run-errors';

/** What a run route answers with: the whole detail, or its comment state. */
export type RunReplyView = 'detail' | typeof SHARED_RUN_COMMENTS_VIEW;

/**
 * The route's `view` query. Absent is the whole detail; anything other than
 * one `comments` (a typo, or `view` repeated) is a 400, so a request never
 * silently answers the 5 MiB detail or a view it didn't ask for. Parse it
 * before the write, so a refused query writes nothing.
 */
export function parseRunReplyView(request: Request): RunReplyView {
  const views = new URL(request.url).searchParams.getAll('view');
  if (views.length === 0) return 'detail';
  if (views.length === 1 && views[0] === SHARED_RUN_COMMENTS_VIEW)
    return SHARED_RUN_COMMENTS_VIEW;
  throw new RunParseError(`view must be ${SHARED_RUN_COMMENTS_VIEW}`);
}

/**
 * A detail's comment state. Only messages a matched thread is anchored to
 * cross, once each and in transcript order, with their anchor preview as
 * `text`; an orphaned anchor has no message to preview.
 */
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
  };
}

/** The route's answer for `view`. */
export function runReply(
  detail: SharedRunDetail,
  view: RunReplyView,
): SharedRunDetail | SharedRunCommentsView {
  return view === SHARED_RUN_COMMENTS_VIEW
    ? sharedRunCommentsView(detail)
    : detail;
}
