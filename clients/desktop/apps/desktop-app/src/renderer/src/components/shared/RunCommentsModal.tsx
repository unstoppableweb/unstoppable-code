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
const SEND_ERROR =
  "Couldn't post this comment. If it isn't shown above, change it before you send it again.";
const STATUS_ERROR = "Couldn't update this thread.";

const MARKDOWN_OPTIONS = markdownOptions({});
type RunComments = NonNullable<ListRunCommentsResponse['comments']>;
type RunCommentThread = RunComments['commentThreads'][number];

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
  const [errorRecorded, setErrorRecorded] = useState(false);
  const [newComment, setNewComment] = useState('');
  const [pending, setPending] = useState(false);
  const newCommentKey = useCommentSendKey();
  const shown = useRef<RunComments | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return (): void => {
      alive.current = false;
    };
  }, []);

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

      const badgeIsNewer =
        sharedRun.commentRevision !== undefined &&
        sharedRun.commentRevision > commentRevision;
      if (!badgeIsNewer)
        void useChatStore
          .getState()
          .setSharedRun(projectId, worktreeId, chatId, seenSharedRun)
          .catch(() => undefined);
      void window.api.runs
        .markCommentsSeen({
          projectId,
          worktreeId,
          chatId,
          commentRevision,
          externalId: sharedRun.externalId,
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
        });
    },
    [chatId, projectId, worktreeId],
  );

  const applyComments = useCallback(
    (next: RunComments | null, failure: string, recorded = false): boolean => {
      if (!alive.current) return false;
      if (!next) {
        setError(failure);
        setErrorRecorded(recorded);
        return false;
      }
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

  const reconcile = useCallback(
    async (draft: CommentSendKey, threadId?: string): Promise<boolean> => {
      let reread: RunComments | null = null;
      try {
        reread = (
          await window.api.runs.listComments({ projectId, worktreeId, chatId })
        ).comments;
      } catch (error) {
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
      reportClientAppError(error);
      recorded = true;
    }
    if (!posted) posted = await reconcile(draft);
    if (posted) {
      newCommentKey.settle();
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

function anchorReferenceText(thread: RunCommentThread): string | null {
  if (thread.anchor.kind !== 'message') {
    return null;
  }
  if (thread.anchorState === 'orphaned') {
    return 'Anchored message is no longer in this run';
  }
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
  const runKey = [
    target.projectId,
    target.worktreeId,
    target.chatId,
    shareId ?? '',
  ].join('\u0000');
  return <RunCommentsModal key={runKey} target={target} onClose={close} />;
}
