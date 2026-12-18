'use client';

import { DocumentProse } from '@canopy/ui-shared/components/Markdown';
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import { MessageSquare, RefreshCw } from 'lucide-react';
import { SelectionCommentPopover } from './selection-comment-popover';
import type {
  SharedPlanDetail,
  WirePlanComment,
  WirePlanCommentThread,
} from '@canopy/protocol/plans';
import {
  Button,
  Markdown,
  PlanCommentComposer,
  PlanReviewComment,
  PlanReviewThread,
  type PlanReviewAuthor,
} from '@canopy/ui-shared';
import { PLAN_MARKDOWN_OPTIONS } from '@canopy/ui-app/plan-markdown';
import { SourcePositionMarkdown } from '@canopy/ui-shared/components/SourcePositionMarkdown';
import {
  createPlanCommentThreadAction,
  refreshSharedPlanDetailAction,
  replyToPlanCommentThreadAction,
  setPlanCommentThreadStatusAction,
  type PlanCommentActionResult,
} from './actions';
import {
  usePlanSubscription,
  type PlanSubscriptionState,
} from '@/lib/realtime/plan-subscription';
import {
  buildAnchorFromSelection,
  resolveBlockOffsets,
  type BlockOffsets,
} from './plan-selection-anchor';
import {
  Stack,
  ErrorBanner,
  EmptyState,
  EmptyStateRow,
  Surface,
} from '@canopy/ui-shared/components';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Dot } from '@canopy/ui-shared/primitives/Badge';

// Theme-aware prose container mirroring the Portal chat renderer
// (apps/web/src/components/remote-control/chat/message-renderer.tsx) so headings,
// lists, code, and dark mode all read correctly.

interface SharedPlanViewProps {
  planId: string;
  initialDetail: SharedPlanDetail;
  /** External id of the signed-in viewer, to mark their own comments. */
  viewerUserId: string;
}

/**
 * Map a wire comment to the shared review author shape: the owner reads "Plan
 * owner", the agent keeps its role, and a teammate uses their display name
 * (marked "you" when it is the signed-in viewer).
 */
function toReviewAuthor(
  comment: WirePlanComment,
  viewerUserId: string,
): PlanReviewAuthor {
  switch (comment.author) {
    case 'agent':
      return { name: 'Agent', kind: 'agent' };
    case 'user':
      return { name: 'Plan owner', kind: 'user' };
    case 'remote': {
      const name = comment.remoteAuthor?.displayName ?? 'Teammate';
      return {
        name,
        kind: 'remote',
        isYou: comment.remoteAuthor?.userId === viewerUserId,
      };
    }
  }
}

/**
 * Standalone shared-plan view (CAN-393). Renders plan content and comment
 * threads, and lets a permitted teammate author / reply / resolve comments via
 * server actions. Plan content itself is read-only here (mutation stays
 * creator-only on the desktop).
 */
export function SharedPlanView({
  planId,
  initialDetail,
  viewerUserId,
}: SharedPlanViewProps): JSX.Element {
  const [detail, setDetail] = useState<SharedPlanDetail>(initialDetail);
  const [newComment, setNewComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  // A live text selection inside the plan content, used to anchor a comment to
  // the highlighted passage (mirrors the desktop highlight-to-comment flow).
  const [selection, setSelection] = useState<{
    text: string;
    top: number;
    left: number;
    block: BlockOffsets | null;
  } | null>(null);
  const [anchorComposerOpen, setAnchorComposerOpen] = useState(false);
  const [anchorBody, setAnchorBody] = useState('');
  // The owner stopped sharing (or this viewer lost access): any action that
  // answers `notFound` swaps the plan for the empty state for good (CAN-5904).
  const [noLongerShared, setNoLongerShared] = useState(false);
  const noLongerSharedRef = useRef(false);
  // A result that lands after the viewer left this view must not reload the
  // page they navigated to (CAN-10296). A layout effect clears it in the
  // navigation's commit; a passive cleanup would run too late.
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Stable across renders (only touches state setters), so callbacks that close
  // over it — `refetch`, anchor composer handlers, the child `onResult` — can
  // safely depend on it without re-creating every render.
  const applyResult = useCallback(
    (result: PlanCommentActionResult): boolean => {
      if (result.ok && result.detail) {
        setDetail(result.detail);
        setError(null);
        return true;
      }
      if (result.notFound === true) {
        noLongerSharedRef.current = true;
        setNoLongerShared(true);
        return false;
      }
      // An expired 2FA proof (CAN-10296): reload, as the stream's 401 does, so
      // the protected route asks the viewer to verify instead of showing a
      // stale plan.
      if (result.twoFactorRequired === true) {
        if (mountedRef.current) window.location.reload();
        return false;
      }
      setError(result.error ?? "Couldn't add your comment.");
      return false;
    },
    [],
  );

  // Pull fresh authoritative detail through the durable read path. Drives both
  // the live `plan.detail` subscription and the manual Refresh button — state
  // never re-inits from props after mount, so this is the only way to update.
  const refetch = useCallback(async (): Promise<void> => {
    if (noLongerSharedRef.current) {
      return;
    }
    const result = await refreshSharedPlanDetailAction(planId);
    applyResult(result);
  }, [planId, applyResult]);

  // Live subscription: every `plan.detail` signal (and each post-error reopen)
  // refetches the authoritative detail. When the stream is gated off the hook
  // reports `disabled` and the manual Refresh button is the fallback; a
  // refusal after the stream had opened ends the view: a 401 (signed out, in
  // this tab or another) reloads, so the protected route asks the viewer to
  // sign in; otherwise one refetch shows a plan deleted, unshared or no longer
  // readable as unavailable (CAN-10270).
  const subscriptionState = usePlanSubscription({
    planId,
    enabled: !noLongerShared,
    onSignal: () => void refetch(),
    onReconnect: () => void refetch(),
    onRefused: (status) => {
      if (status === 401) window.location.reload();
      else void refetch();
    },
  });

  const clearSelection = useCallback((): void => {
    setSelection(null);
    setAnchorComposerOpen(false);
    setAnchorBody('');
    window.getSelection()?.removeAllRanges();
  }, []);

  const handleContentMouseUp = useCallback((): void => {
    const container = contentRef.current;
    if (!container) {
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      // A plain click (no selection) dismisses a pending highlight affordance,
      // unless the composer is already open.
      if (!anchorComposerOpen) {
        setSelection(null);
      }
      return;
    }
    const text = sel.toString();
    const range = sel.getRangeAt(0);
    if (
      text.trim().length === 0 ||
      !container.contains(range.commonAncestorContainer)
    ) {
      return;
    }
    const rect = range.getBoundingClientRect();
    const block = resolveBlockOffsets(range, container);
    setSelection({
      text,
      top: rect.top,
      left: rect.left + rect.width / 2,
      block,
    });
    setAnchorComposerOpen(false);
    setAnchorBody('');
  }, [anchorComposerOpen]);

  const addAnchoredComment = async (): Promise<void> => {
    const body = anchorBody.trim();
    if (!selection || body.length === 0 || pending) {
      return;
    }
    setPending(true);
    const anchor = buildAnchorFromSelection(
      selection.text,
      detail.content,
      selection.block,
    );
    const result = await createPlanCommentThreadAction(planId, body, anchor);
    if (applyResult(result)) {
      clearSelection();
    }
    setPending(false);
  };

  const addComment = async (): Promise<void> => {
    const body = newComment.trim();
    if (body.length === 0 || pending) {
      return;
    }
    setPending(true);
    const result = await createPlanCommentThreadAction(planId, body);
    if (applyResult(result)) {
      setNewComment('');
    }
    setPending(false);
  };

  if (noLongerShared) {
    return (
      <div
        className="mx-auto flex max-w-3xl flex-col gap-6 p-6"
        data-testid="shared-plan-view"
      >
        <EmptyState
          testId="shared-plan-no-longer-shared"
          title="This plan is no longer shared with you"
          subtitle="Ask the owner to share it again."
        />
      </div>
    );
  }

  return (
    <div
      className="mx-auto flex max-w-3xl flex-col gap-6 p-6"
      data-testid="shared-plan-view"
    >
      <header className="flex items-start justify-between gap-4">
        <Stack gap="tight" className="min-w-0">
          <Heading level={1} variant="page" truncate>
            {detail.title}
          </Heading>
          <p className="text-s fg-secondary">
            Shared {detail.shareScope} · revision {detail.remoteRevisionNumber}
          </p>
        </Stack>
        <div className="flex shrink-0 items-center gap-3">
          <PlanLiveIndicator state={subscriptionState} />
          <Button onClick={() => void refetch()} data-testid="plan-refresh">
            <RefreshCw size={14} />
            Refresh
          </Button>
        </div>
      </header>

      <Surface as="section" variant="base" corner="16" padding="default">
        <DocumentProse
          ref={contentRef}
          onMouseUp={handleContentMouseUp}
          data-testid="plan-content"
        >
          <SourcePositionMarkdown options={PLAN_MARKDOWN_OPTIONS}>
            {detail.content}
          </SourcePositionMarkdown>
        </DocumentProse>
      </Surface>

      {selection && (
        <SelectionCommentPopover
          selection={selection}
          composerOpen={anchorComposerOpen}
          body={anchorBody}
          pending={pending}
          onOpenComposer={() => setAnchorComposerOpen(true)}
          onChangeBody={setAnchorBody}
          onSubmit={() => void addAnchoredComment()}
          onCancel={clearSelection}
        />
      )}

      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2 fg-primary">
          <MessageSquare size={16} aria-hidden="true" />
          <Heading level={2} variant="title">
            Comments ({detail.commentThreads.length})
          </Heading>
        </div>

        {detail.commentThreads.length === 0 && (
          <EmptyStateRow title="No comments yet. Be the first to leave feedback." />
        )}

        {detail.commentThreads.map((thread) => (
          <CommentThreadCard
            key={thread.id}
            planId={planId}
            thread={thread}
            viewerUserId={viewerUserId}
            onResult={applyResult}
          />
        ))}

        <Surface gap="inline" variant="base" corner="16" padding="default">
          <p className="text-s font-medium fg-primary">Add a comment</p>
          <PlanCommentComposer
            value={newComment}
            onChange={setNewComment}
            onSubmit={() => void addComment()}
            submitLabel="Comment"
            submitDisabled={pending || newComment.trim().length === 0}
            inputTestId="plan-new-comment-input"
            submitTestId="plan-add-comment"
            placeholder="Leave feedback for the plan owner… (Enter to send, Shift+Enter for a new line)"
          />
          <ErrorBanner errorSource="shared-plan" error={error} />
        </Surface>
      </section>
    </div>
  );
}

interface PlanLiveIndicatorProps {
  state: PlanSubscriptionState;
}

/**
 * Minimal live/reconnecting status dot for the plan header (CAN-394), following
 * the affordance in `components/team/team-feed-section.tsx`: green when the
 * stream is open, a pulsing amber while (re)connecting, and gray when the stream
 * is gated off — in which case the adjacent Refresh button is the fallback.
 */
function PlanLiveIndicator({ state }: PlanLiveIndicatorProps): JSX.Element {
  const label =
    state === 'open'
      ? 'Live'
      : state === 'disabled'
        ? 'Live updates off'
        : 'Connecting…';
  const dotTone =
    state === 'open'
      ? 'success'
      : state === 'disabled'
        ? 'filter'
        : 'attention';

  return (
    <span
      data-testid="plan-live-indicator"
      data-state={state}
      title={label}
      className="inline-flex items-center gap-1.5 text-xs fg-secondary"
    >
      <Dot tone={dotTone} pulse={state === 'connecting'} />
      <span className="sr-only">{label}</span>
    </span>
  );
}

interface CommentThreadCardProps {
  planId: string;
  thread: WirePlanCommentThread;
  viewerUserId: string;
  onResult: (result: PlanCommentActionResult) => boolean;
}

function CommentThreadCard({
  planId,
  thread,
  viewerUserId,
  onResult,
}: CommentThreadCardProps): JSX.Element {
  const [reply, setReply] = useState('');
  const [pending, setPending] = useState(false);
  // Resolved threads start collapsed to keep the focus on open feedback.
  const [collapsed, setCollapsed] = useState(thread.status === 'resolved');
  const firstComment = thread.comments[0];

  const submitReply = async (): Promise<void> => {
    const body = reply.trim();
    if (body.length === 0 || pending) {
      return;
    }
    setPending(true);
    const result = await replyToPlanCommentThreadAction(
      planId,
      thread.id,
      body,
    );
    if (onResult(result)) {
      setReply('');
    }
    setPending(false);
  };

  const toggleStatus = async (): Promise<void> => {
    if (pending) {
      return;
    }
    setPending(true);
    const next = thread.status === 'resolved' ? 'open' : 'resolved';
    const result = await setPlanCommentThreadStatusAction(
      planId,
      thread.id,
      next,
    );
    if (onResult(result)) {
      // Collapse on resolve, expand on reopen.
      setCollapsed(next === 'resolved');
    }
    setPending(false);
  };

  const anchored = !thread.anchor.unanchored && thread.anchor.quote.length > 0;
  // Header reference: the anchored passage when present, otherwise — once
  // collapsed — a snippet of the first comment so the summary row reads well.
  const reference = anchored
    ? {
        text: `“${thread.anchor.renderedText ?? thread.anchor.quote}”`,
        outdated: thread.anchorState === 'outdated',
      }
    : collapsed && firstComment
      ? { text: firstComment.body }
      : undefined;

  return (
    <PlanReviewThread
      dataTestId="plan-comment-thread"
      dataAttributes={{
        'data-thread-status': thread.status,
        'data-collapsed': String(collapsed),
      }}
      status={thread.status}
      commentCount={thread.comments.length}
      reference={reference}
      collapsed={collapsed}
      onToggleCollapsed={() => setCollapsed((value) => !value)}
      footer={
        <PlanCommentComposer
          value={reply}
          onChange={setReply}
          onSubmit={() => void submitReply()}
          submitLabel="Reply"
          submitDisabled={pending || reply.trim().length === 0}
          inputTestId="plan-reply-input"
          submitTestId="plan-reply-submit"
          secondaryAction={{
            label: thread.status === 'resolved' ? 'Reopen' : 'Resolve',
            onClick: () => void toggleStatus(),
            dataTestId: 'plan-resolve-toggle',
          }}
        />
      }
    >
      {thread.comments.map((comment) => (
        <PlanReviewComment
          key={comment.id}
          dataTestId="plan-comment"
          author={toReviewAuthor(comment, viewerUserId)}
          timestamp={comment.createdAt}
        >
          <DocumentProse>
            <Markdown options={PLAN_MARKDOWN_OPTIONS}>{comment.body}</Markdown>
          </DocumentProse>
        </PlanReviewComment>
      ))}
    </PlanReviewThread>
  );
}
