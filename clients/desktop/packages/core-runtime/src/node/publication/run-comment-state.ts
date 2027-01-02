import {
  SharedRunCommentStateSchema,
  type SharedRunCommentDetail,
  type SharedRunCommentState,
} from '@canopy/protocol/canopy-core';

const ANCHOR_TEXT_LENGTH = 256;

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

export function sharedRunCommentState(
  detail: SharedRunCommentDetail,
): SharedRunCommentState {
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
