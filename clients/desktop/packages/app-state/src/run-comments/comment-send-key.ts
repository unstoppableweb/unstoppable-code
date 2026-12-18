import { useCallback, useRef } from 'react';

/** A comment draft's body, the key it is sent under, and its first send. */
export interface CommentSendKey {
  readonly body: string;
  readonly key: string;
  /** When this draft was first sent, in ms since the epoch (this clock). */
  readonly sentAt: number;
  /** Comments already on screen at the first send: never this draft. */
  readonly shownBefore: ReadonlySet<string>;
  /** The viewer who sent it: another account's comment is never this draft. */
  readonly viewerUserId: string | null;
}

/** The comment state a reconcile reads: who is viewing, and the threads. */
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

/** How far the server's clock may run behind this one. */
export const COMMENT_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * The key to send `body` under (CAN-10347). The same draft keeps its key and
 * first send time, so resubmitting it after an uncertain send replays that
 * write and a backend that honors same-key replays never posts it twice. A
 * different body gets a new key: reusing one would be refused as a
 * conflicting replay. The key never depends on the viewer: after an account
 * switch the ledger, scoped per account, keeps a retry from posting twice.
 */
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

/**
 * Whether a draft whose send failed has landed after all: the comment of the
 * viewer who sent it (a snapshot read as another account never counts), with
 * the exact body (hosted stores it verbatim), created no earlier than the
 * draft's first send less the clock skew and not already on screen then, so
 * an older identical comment never counts. With `threadId` it looks for a reply in that thread (never its
 * opening comment); without it, for a new thread that opens with the draft.
 */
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
    // A new thread opens with the draft; a reply is never the opener.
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

/**
 * Whether any of these snapshots shows the draft posted (see commentLanded).
 * After a failed send, the re-read (null when it failed) and the snapshot on
 * screen are both proof: a stale re-read can miss what the shown one has.
 */
export function draftLanded(
  draft: CommentSendKey,
  snapshots: readonly (PostedCommentState | null)[],
  threadId?: string,
): boolean {
  return snapshots.some(
    (snapshot) => snapshot !== null && commentLanded(snapshot, draft, threadId),
  );
}

/**
 * One send key per comment draft, kept in memory only: a reload starts a fresh
 * key. Call `draftFor` with the trimmed body, the comments on screen and their
 * viewer before each send, and `settle` once the comment is known to be posted.
 */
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
