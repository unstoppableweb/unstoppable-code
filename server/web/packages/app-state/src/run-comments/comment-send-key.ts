import { useCallback, useRef } from 'react';

export interface CommentSendKey {
  readonly body: string;
  readonly key: string;
  readonly sentAt: number;
  readonly shownBefore: ReadonlySet<string>;
  readonly viewerUserId: string | null;
}

export interface PostedCommentState {
  readonly viewerUserId: string | null;
  readonly commentThreads: readonly {
    readonly id: string;
    readonly comments: readonly {
      readonly id: string;
      readonly author: { readonly userId: string };
      readonly body: string;
      readonly createdAt: string;
    }[];
  }[];
}

export const COMMENT_CLOCK_SKEW_MS = 5 * 60_000;

export function nextCommentSendKey(
  current: CommentSendKey | null,
  body: string,
  mint: () => string,
  now: () => number,
  shown: readonly { readonly id: string }[],
  viewerUserId: string | null,
): CommentSendKey {
  return current?.body === body
    ? current
    : {
        body,
        key: mint(),
        sentAt: now(),
        shownBefore: new Set(shown.map((comment) => comment.id)),
        viewerUserId,
      };
}

export function commentLanded(
  state: PostedCommentState,
  draft: CommentSendKey,
  threadId?: string,
): boolean {
  const viewer = state.viewerUserId;
  if (viewer === null || viewer !== draft.viewerUserId) return false;
  const since = draft.sentAt - COMMENT_CLOCK_SKEW_MS;
  return state.commentThreads.some((thread) => {
    if (threadId !== undefined && thread.id !== threadId) return false;
    const candidates =
      threadId === undefined
        ? thread.comments.slice(0, 1)
        : thread.comments.slice(1);
    return candidates.some(
      (comment) =>
        !draft.shownBefore.has(comment.id) &&
        comment.author.userId === viewer &&
        comment.body === draft.body &&
        Date.parse(comment.createdAt) >= since,
    );
  });
}

export function draftLanded(
  draft: CommentSendKey,
  snapshots: readonly (PostedCommentState | null)[],
  threadId?: string,
): boolean {
  return snapshots.some(
    (snapshot) => snapshot !== null && commentLanded(snapshot, draft, threadId),
  );
}

export function useCommentSendKey(): {
  readonly draftFor: (
    body: string,
    shown: readonly { readonly id: string }[],
    viewerUserId: string | null,
  ) => CommentSendKey;
  readonly settle: () => void;
} {
  const current = useRef<CommentSendKey | null>(null);
  const draftFor = useCallback(
    (
      body: string,
      shown: readonly { readonly id: string }[],
      viewerUserId: string | null,
    ): CommentSendKey => {
      current.current = nextCommentSendKey(
        current.current,
        body,
        () => crypto.randomUUID(),
        Date.now,
        shown,
        viewerUserId,
      );
      return current.current;
    },
    [],
  );
  const settle = useCallback((): void => {
    current.current = null;
  }, []);
  return { draftFor, settle };
}
