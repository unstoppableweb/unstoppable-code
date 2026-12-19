import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import {
  CenteredLoadingSpinner,
  DelayedLoadingPlaceholder,
  ErrorBanner,
  Markdown,
  markdownOptions,
  PlanCommentComposer,
  type PlanReviewAuthor,
  PlanReviewComment,
  PlanReviewThread,
  Surface,
} from '@canopy/ui-shared/components';
import type { ListRunCommentsResponse } from '@canopy/desktop-shared/types';
import {
  draftLanded,
  useCommentSendKey,
  type CommentSendKey,
} from '@canopy/app-state/run-comments';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { DialogModal } from '@/components/shared/DialogModal';
import { brandText } from '@/lib/brand';
import { useChatStore } from '@/stores/chatStore';
import {
  useRunCommentsStore,
  type RunCommentsTarget,
} from '@/stores/runCommentsStore';

const TITLE = 'Run comments';
const SLOW_LOADING_NOTE = 'Still loading comments…';
const EMPTY_LABEL = 'No comments on this shared run yet.';
const UNAVAILABLE_LABEL = `Comments aren't available for this session. It may no longer be shared, or the connected ${brandText.appName} Cloud doesn't support run comments yet.`;
const GENERIC_ERROR = 'Unable to load comments.';
// CAN-10347: a failed send may still have posted. A resubmit of the same text
// is never sent twice, so the way out of a truly lost send is changing it.
const SEND_ERROR =
  "Couldn't post this comment. If it isn't shown above, change it before you send it again.";
const STATUS_ERROR = "Couldn't update this thread.";

const MARKDOWN_OPTIONS = markdownOptions({});
type RunComments = NonNullable<ListRunCommentsResponse['comments']>;
type RunCommentThread = RunComments['commentThreads'][number];

/**
 * Whether `next` is older than the snapshot on screen. Without two comparable
 * revisions it is not: the answer is taken.
 */
function olderThanShown(shown: RunComments | null, next: RunComments): boolean {
  return (
    shown !== null &&
    Number.isFinite(shown.commentRevision) &&
    Number.isFinite(next.commentRevision) &&
    shown.commentRevision > next.commentRevision
  );
}

const PROSE_CLASS =
  'prose prose-sm [--tw-prose-body:var(--fg-primary)] dark:prose-invert max-w-none break-words prose-code:fg-accent prose-code:before:content-none prose-code:after:content-none prose-headings:fg-primary prose-strong:fg-primary';

/**
 * Read + reply surface for comments left on a run this desktop user shared
 * (CAN-397).
 *
 * Comments are SERVER-AUTHORITATIVE. Every read and every mutation is a
 * pass-through to Canopy Cloud through `runs:comments:*` IPC, and each response
 * carries the run's fresh comment state, which replaces local state
 * wholesale. There is no desktop-local comment store, no optimistic write, and
 * no merge algorithm — the same rule the main process and the web viewer follow.
 */
export function RunCommentsModal({
  target,
  onClose,
}: {
  target: RunCommentsTarget;
  onClose: () => void;
}): JSX.Element {
  const { projectId, worktreeId, chatId } = target;
  const [comments, setComments] = useState<RunComments | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The shown failure was already recorded by its catch; the banner records
  // nothing, so it counts once.
  const [errorRecorded, setErrorRecorded] = useState(false);
  const [newComment, setNewComment] = useState('');
  const [pending, setPending] = useState(false);
  const newCommentKey = useCommentSendKey();
  // The snapshot on screen, read synchronously by late answers.
  const shown = useRef<RunComments | null>(null);
  // False once this dialog unmounts: another run or share took its place.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return (): void => {
      alive.current = false;
    };
  }, []);

  /**
   * Clear the unread badge locally to match the revision the user has now
   * seen. `markCommentsSeen` is the durable write (main persists last-seen
   * per run); this keeps the badge in the tab bar / share icon in step without
   * waiting for the next poll tick.
   */
  const markSeen = useCallback(
    (commentRevision: number): void => {
      if (!alive.current) return;
      const tabs =
        useChatStore.getState().worktreeChats[`${projectId}/${worktreeId}`]
          ?.tabs ?? [];
      const tab = tabs.find((candidate) => candidate.id === chatId);
      const sharedRun = tab?.kind === 'file' ? undefined : tab?.sharedRun;
      if (!sharedRun) {
        return;
      }
      const seenSharedRun = {
        ...sharedRun,
        commentRevision,
        unreadCommentCount: 0,
      };

      // Opening the authoritative comments means the user has seen this
      // revision. Clear the presentation immediately while the two durable
      // writes (the comment registry and canonical tab metadata) settle. A
      // newer revision the poller already put on the tab keeps its badge:
      // this answer never showed those comments.
      const badgeIsNewer =
        sharedRun.commentRevision !== undefined &&
        sharedRun.commentRevision > commentRevision;
      if (!badgeIsNewer)
        void useChatStore
          .getState()
          .setSharedRun(projectId, worktreeId, chatId, seenSharedRun)
          .catch(() => undefined);
      void window.api.runs
        // The run this dialog shows: a mark that runs after the chat was
        // shared again leaves the new run's marker alone (CAN-10301 A2).
        .markCommentsSeen({
          projectId,
          worktreeId,
          chatId,
          commentRevision,
          externalId: sharedRun.externalId,
        })
        .catch((error: unknown) => {
          // The user saw these comments, so a failed durable write leaves the
          // badge cleared and restores nothing. Main still counts them unseen,
          // so they return in the unread total with the next new revision.
          reportClientAppError(error);
        });
    },
    [chatId, projectId, worktreeId],
  );

  /*
   * The comment snapshot contract (CAN-10347). Every answer that carries the
   * run's comments (the first load, a send, a reply, a status change, a
   * reconcile re-read) goes through applyComments.
   * - Authoritative: the newest snapshot by commentRevision. An answer older
   *   than the one shown changes nothing; one without a comparable revision
   *   is taken.
   * - Effects: setComments and markSeen run only for a newer-or-equal answer,
   *   and only while this dialog is mounted (alive). The host keys the dialog
   *   on its run and share id, so a mounted dialog is still that share.
   * - A send is posted when its own answer is a snapshot, or when a reconcile
   *   finds the draft in the re-read or in the shown snapshot (draftLanded),
   *   even when the re-read failed.
   *   Then the key settles and the composer clears if it still holds the
   *   draft; otherwise SEND_ERROR shows and the key is kept.
   * - Reported: a failed read or write shows its banner and is recorded once,
   *   by its catch or else by the banner;
   *   a stale or late answer changes nothing, the banner included.
   * The poller's updates (useRunCommentUpdates) touch only the tab's badge,
   * never this snapshot.
   */
  const applyComments = useCallback(
    (next: RunComments | null, failure: string, recorded = false): boolean => {
      if (!alive.current) return false;
      if (!next) {
        setError(failure);
        setErrorRecorded(recorded);
        return false;
      }
      // Stale: nothing changes, the banner included.
      if (olderThanShown(shown.current, next)) return true;
      setError(null);
      shown.current = next;
      setComments(next);
      markSeen(next.commentRevision);
      return true;
    },
    [markSeen],
  );

  const load = useCallback((): void => {
    setLoading(true);
    void window.api.runs
      .listComments({ projectId, worktreeId, chatId })
      .then((response) => {
        if (response.comments) applyComments(response.comments, GENERIC_ERROR);
        else if (alive.current && shown.current === null) {
          setComments(null);
          setError(null);
        }
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        applyComments(null, GENERIC_ERROR, true);
      })
      .finally(() => {
        if (alive.current) setLoading(false);
      });
  }, [applyComments, chatId, projectId, worktreeId]);

  useEffect(() => {
    load();
  }, [load]);

  /**
   * After a failed send, whether the draft landed anyway. The re-read, when
   * it succeeds, goes through applyComments like any answer; the draft
   * counts as posted when the re-read or the snapshot shown before it holds
   * it, so a failed or stale re-read still finds a draft already on screen.
   */
  const reconcile = useCallback(
    async (draft: CommentSendKey, threadId?: string): Promise<boolean> => {
      let reread: RunComments | null = null;
      try {
        reread = (
          await window.api.runs.listComments({ projectId, worktreeId, chatId })
        ).comments;
      } catch (error) {
        // Recorded; the shown snapshot may still show the draft.
        reportClientAppError(error);
      }
      if (!alive.current) return false;
      const before = shown.current;
      if (reread !== null) applyComments(reread, SEND_ERROR);
      return draftLanded(draft, [reread, before], threadId);
    },
    [applyComments, chatId, projectId, worktreeId],
  );

  const addComment = async (): Promise<void> => {
    const body = newComment.trim();
    if (body.length === 0 || pending) {
      return;
    }
    setPending(true);
    const draft = newCommentKey.draftFor(
      body,
      shown.current?.commentThreads.flatMap((thread) => thread.comments) ?? [],
      shown.current?.viewerUserId ?? null,
    );
    let posted = false;
    let recorded = false;
    try {
      const result = await window.api.runs.createCommentThread(
        { projectId, worktreeId, chatId, body },
        { idempotencyKey: draft.key },
      );
      posted = applyComments(result.comments, SEND_ERROR);
    } catch (error) {
      // Recorded, then reconciled below: the send may have landed.
      reportClientAppError(error);
      recorded = true;
    }
    if (!posted) posted = await reconcile(draft);
    if (posted) {
      newCommentKey.settle();
      // Text typed while the send was pending stays.
      setNewComment((current) =>
        current.trim() === draft.body ? '' : current,
      );
    } else {
      applyComments(null, SEND_ERROR, recorded);
    }
    setPending(false);
  };

  const threads = comments?.commentThreads ?? [];

  return (
    <DialogModal
      inset="flush"
      title={TITLE}
      subtitle={target.title}
      onClose={onClose}
      maxWidth="2xl"
      dataTestId="run-comments-modal"
    >
      {loading && comments === null ? (
        <DelayedLoadingPlaceholder className="" slowNote={SLOW_LOADING_NOTE}>
          <div className="box-content flex min-h-full flex-1 py-12">
            <CenteredLoadingSpinner className="" />
          </div>
        </DelayedLoadingPlaceholder>
      ) : comments === null ? (
        <p className="text-s fg-secondary" data-testid="run-comments-empty">
          {error ?? UNAVAILABLE_LABEL}
        </p>
      ) : (
        // Blocked: comment bodies, reviewer names, and quoted transcript text.
        <div className={`${POSTHOG_REPLAY_BLOCK_CLASS} flex flex-col gap-3`}>
          {threads.length === 0 ? (
            <p className="text-s fg-secondary" data-testid="run-comments-empty">
              {EMPTY_LABEL}
            </p>
          ) : (
            threads.map((thread) => (
              <RunCommentThreadCard
                key={thread.id}
                target={target}
                thread={thread}
                viewerUserId={comments.viewerUserId}
                onComments={applyComments}
                onReconcile={reconcile}
              />
            ))
          )}

          <Surface variant="base" corner="16" padding="compact">
            <PlanCommentComposer
              value={newComment}
              onChange={setNewComment}
              onSubmit={() => void addComment()}
              submitLabel="Comment"
              compact
              submitDisabled={pending || newComment.trim().length === 0}
              inputTestId="run-comments-new-input"
              submitTestId="run-comments-add"
              placeholder="Reply to reviewers… (Enter to send, Shift+Enter for a new line)"
            />
          </Surface>

          <ErrorBanner
            errorSource="run-comments-error"
            className=""
            error={error}
            errorRecordingDisabled={errorRecorded}
            testId="run-comments-error"
          />
        </div>
      )}
    </DialogModal>
  );
}

/**
 * Project a wire comment author into the shared `PlanReviewAuthor` shape. Run
 * comments are always authored by an authenticated principal, so `kind` is
 * always `'user'`; a deleted author row arrives with an empty `userId` and
 * renders as an unresolvable name rather than dropping the comment.
 */
function toReviewAuthor(
  comment: RunCommentThread['comments'][number],
  viewerUserId: string | null,
): PlanReviewAuthor {
  const name =
    comment.author.displayName && comment.author.displayName.length > 0
      ? comment.author.displayName
      : 'Unknown';
  return {
    name,
    kind: 'user',
    isYou:
      viewerUserId !== null &&
      comment.author.userId.length > 0 &&
      comment.author.userId === viewerUserId,
  };
}

/** Short, single-line preview of the message a thread is anchored to. */
function anchorReferenceText(thread: RunCommentThread): string | null {
  if (thread.anchor.kind !== 'message') {
    return null;
  }
  if (thread.anchorState === 'orphaned') {
    // Expected, not exceptional: truncation, the `helper:` filter, or a
    // narrowed re-share can drop the anchored message. Say so rather than
    // hiding the thread.
    return 'Anchored message is no longer in this run';
  }
  // Main collapses whitespace and cuts it to 256 characters.
  const text = thread.anchorText ?? '';
  if (text.length === 0) {
    return 'On a transcript message';
  }
  return text.length > 120 ? `“${text.slice(0, 120)}…”` : `“${text}”`;
}

function RunCommentThreadCard({
  target,
  thread,
  viewerUserId,
  onComments,
  onReconcile,
}: {
  target: RunCommentsTarget;
  thread: RunCommentThread;
  viewerUserId: string | null;
  onComments: (
    comments: RunComments | null,
    failure: string,
    recorded?: boolean,
  ) => boolean;
  onReconcile: (draft: CommentSendKey, threadId: string) => Promise<boolean>;
}): JSX.Element {
  const [reply, setReply] = useState('');
  const [pending, setPending] = useState(false);
  const [collapsed, setCollapsed] = useState(thread.status === 'resolved');
  const replyKey = useCommentSendKey();

  const submitReply = async (): Promise<void> => {
    const body = reply.trim();
    if (body.length === 0 || pending) {
      return;
    }
    setPending(true);
    const draft = replyKey.draftFor(body, thread.comments, viewerUserId);
    let posted = false;
    let recorded = false;
    try {
      const result = await window.api.runs.replyToCommentThread(
        {
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
          threadId: thread.id,
          body,
        },
        { idempotencyKey: draft.key },
      );
      posted = onComments(result.comments, SEND_ERROR);
    } catch (error) {
      // Recorded, then reconciled below: the send may have landed.
      reportClientAppError(error);
      recorded = true;
    }
    if (!posted) posted = await onReconcile(draft, thread.id);
    if (posted) {
      replyKey.settle();
      setReply((current) => (current.trim() === draft.body ? '' : current));
    } else {
      onComments(null, SEND_ERROR, recorded);
    }
    setPending(false);
  };

  const toggleStatus = async (): Promise<void> => {
    if (pending) {
      return;
    }
    setPending(true);
    const next = thread.status === 'resolved' ? 'open' : 'resolved';
    try {
      const result = await window.api.runs.setCommentThreadStatus({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        threadId: thread.id,
        status: next,
      });
      if (onComments(result.comments, STATUS_ERROR)) {
        setCollapsed(next === 'resolved');
      }
    } catch (error) {
      reportClientAppError(error);
      onComments(null, STATUS_ERROR, true);
    } finally {
      setPending(false);
    }
  };

  const referenceText = anchorReferenceText(thread);
  const firstComment = thread.comments[0];
  const reference = referenceText
    ? { text: referenceText, outdated: thread.anchorState === 'orphaned' }
    : collapsed && firstComment
      ? { text: firstComment.body }
      : undefined;

  return (
    <PlanReviewThread
      dataTestId="run-comment-thread"
      dataAttributes={{
        'data-thread-status': thread.status,
        'data-anchor-kind': thread.anchor.kind,
        'data-anchor-state': thread.anchorState,
      }}
      status={thread.status}
      commentCount={thread.comments.length}
      reference={reference}
      collapsed={collapsed}
      compact
      onToggleCollapsed={(): void => setCollapsed((value) => !value)}
      footer={
        <PlanCommentComposer
          value={reply}
          onChange={setReply}
          onSubmit={() => void submitReply()}
          submitLabel="Reply"
          compact
          submitDisabled={pending || reply.trim().length === 0}
          inputTestId="run-comment-reply-input"
          submitTestId="run-comment-reply-submit"
          secondaryAction={{
            label: thread.status === 'resolved' ? 'Reopen' : 'Resolve',
            onClick: () => void toggleStatus(),
            dataTestId: 'run-comment-resolve-toggle',
          }}
        />
      }
    >
      {thread.comments.map((comment) => (
        <PlanReviewComment
          key={comment.id}
          dataTestId="run-comment"
          author={toReviewAuthor(comment, viewerUserId)}
          timestamp={comment.createdAt}
          compact
        >
          <div className={PROSE_CLASS}>
            <Markdown options={MARKDOWN_OPTIONS}>{comment.body}</Markdown>
          </div>
        </PlanReviewComment>
      ))}
    </PlanReviewThread>
  );
}

/**
 * Global host for the run-comments modal. Mounted once in `App.tsx` so the
 * panel can be opened from the turn footer, the chat tab-bar session menu, the
 * share-control manage popover, or an OS-notification click without each call
 * site owning modal state.
 */
export function RunCommentsModalHost(): JSX.Element | null {
  const target = useRunCommentsStore((state) => state.target);
  const close = useRunCommentsStore((state) => state.close);
  const shareId = useChatStore((state) => {
    if (!target) return undefined;
    const tab = state.worktreeChats[
      `${target.projectId}/${target.worktreeId}`
    ]?.tabs.find((candidate) => candidate.id === target.chatId);
    return tab?.kind === 'file' ? undefined : tab?.sharedRun?.externalId;
  });
  if (!target) {
    return null;
  }
  // Another run, or a new share of this one, starts a fresh dialog: its draft
  // and send key (CAN-10347) belong to the run they were written for.
  const runKey = [
    target.projectId,
    target.worktreeId,
    target.chatId,
    shareId ?? '',
  ].join('\u0000');
  return <RunCommentsModal key={runKey} target={target} onClose={close} />;
}
