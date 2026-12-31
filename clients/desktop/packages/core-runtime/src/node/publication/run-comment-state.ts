import {
  SharedRunCommentStateSchema,
  type SharedRunCommentDetail,
  type SharedRunCommentState,
} from '@canopy/protocol/canopy-core';

/*
 * A shared run's comment state, built from the hosted run detail
 * (CAN-4169). Shared by Electron main's in-process adapter and core-daemon's
 * comment writes (CAN-10301), so both answer the same state for one detail.
 * The detail's diff, transcript and plans never cross: only the threads, the
 * revision, the viewer and a short preview of each anchored message do.
 */

const ANCHOR_TEXT_LENGTH = 256;

/**
 * A message's text with whitespace runs collapsed and trimmed, cut at
 * ANCHOR_TEXT_LENGTH code units. It walks code points, so a cut never splits
 * a surrogate pair, and stops at the bound instead of normalizing the whole
 * message.
 */
function anchorPreview(text: string): string | null {
  let preview = '';
  let gap = false;
  for (const char of text) {
    if (/\s/.test(char)) {
      gap = preview.length > 0;
      continue;
    }
    const next = gap ? ` ${char}` : char;
    if (preview.length + next.length > ANCHOR_TEXT_LENGTH) break;
    preview += next;
    gap = false;
  }
  return preview.length > 0 ? preview : null;
}

/**
 * The comment state of a run detail, checked against the protocol's state
 * schema; its transcript, diff and plans stay behind. Throws when the detail
 * breaks that schema.
 */
export function sharedRunCommentState(
  detail: SharedRunCommentDetail,
): SharedRunCommentState {
  // Many threads can anchor to one message: preview each message once.
  const texts = new Map<string, string>();
  for (const message of detail.messages)
    if (!texts.has(message.messageId))
      texts.set(message.messageId, message.text);
  const previews = new Map<string, string | null>();
  const anchorText = (
    thread: SharedRunCommentDetail['commentThreads'][number],
  ): string | null => {
    if (thread.anchor.kind !== 'message' || thread.anchorState === 'orphaned')
      return null;
    const { messageId } = thread.anchor;
    let preview = previews.get(messageId);
    if (preview === undefined) {
      preview = anchorPreview(texts.get(messageId) ?? '');
      previews.set(messageId, preview);
    }
    return preview;
  };
  return SharedRunCommentStateSchema.parse({
    commentThreads: detail.commentThreads.map((thread) => ({
      id: thread.id,
      status: thread.status,
      anchor:
        thread.anchor.kind === 'message'
          ? { kind: 'message', messageId: thread.anchor.messageId }
          : { kind: 'run' },
      anchorState: thread.anchorState,
      anchorText: anchorText(thread),
      createdAt: thread.createdAt,
      comments: thread.comments.map((comment) => ({
        id: comment.id,
        author: {
          userId: comment.author.userId,
          displayName: comment.author.displayName,
          image: comment.author.image,
        },
        body: comment.body,
        createdAt: comment.createdAt,
      })),
    })),
    commentRevision: detail.commentRevision,
    viewerUserId: detail.viewerUserId,
  });
}
