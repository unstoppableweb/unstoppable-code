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
  ErrorBanner,
  EmptyState,
  EmptyStateRow,
  PageHeader,
  Surface,
} from '@canopy/ui-shared/components';
import { commentSave } from '@/lib/shared-resources/comment-save';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Dot } from '@canopy/ui-shared/primitives/Badge';

const createThread = commentSave(createPlanCommentThreadAction);
const replyToThread = commentSave(replyToPlanCommentThreadAction);
const setThreadStatus = commentSave(setPlanCommentThreadStatusAction);

interface SharedPlanViewProps {
  planId: string;
  initialDetail: SharedPlanDetail;
  viewerUserId: string;
}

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
  const [selection, setSelection] = useState<{
    text: string;
    top: number;
    left: number;
    block: BlockOffsets | null;
  } | null>(null);
  const [anchorComposerOpen, setAnchorComposerOpen] = useState(false);
  const [anchorBody, setAnchorBody] = useState('');
  const [noLongerShared, setNoLongerShared] = useState(false);
  const noLongerSharedRef = useRef(false);
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
      if (result.twoFactorRequired === true) {
        if (mountedRef.current) window.location.reload();
        return false;
      }
      setError(result.error ?? "Couldn't add your comment.");
      return false;
    },
    [],
  );

  const refetch = useCallback(async (): Promise<void> => {
    if (noLongerSharedRef.current) {
      return;
    }
    const result = await refreshSharedPlanDetailAction(planId);
    applyResult(result);
  }, [planId, applyResult]);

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
    const result = await createThread(planId, body, anchor);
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
    const result = await createThread(planId, body);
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
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-4">
        <PageHeader
          className="sm:flex-1"
          title={detail.title}
          description={
            <>
              Shared {detail.shareScope} · revision{' '}
              {detail.remoteRevisionNumber}
            </>
          }
          inset="none"
        />
        <div className="flex shrink-0 items-center gap-2">
          <PlanLiveIndicator state={subscriptionState} />
          <Button onClick={() => void refetch()} data-testid="plan-refresh">
            <RefreshCw size={14} />
            Refresh
          </Button>
        </div>
      </div>

      <ErrorBanner
        className="sticky top-4 z-10"
        errorSource="shared-plan"
        error={anchorComposerOpen ? null : error}
      />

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
          error={error}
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
        </Surface>
      </section>
    </div>
  );
}

interface PlanLiveIndicatorProps {
  state: PlanSubscriptionState;
}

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
  const [collapsed, setCollapsed] = useState(thread.status === 'resolved');
  const firstComment = thread.comments[0];

  const submitReply = async (): Promise<void> => {
    const body = reply.trim();
    if (body.length === 0 || pending) {
      return;
    }
    setPending(true);
    const result = await replyToThread(planId, thread.id, body);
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
    const result = await setThreadStatus(planId, thread.id, next);
    if (onResult(result)) {
      setCollapsed(next === 'resolved');
    }
    setPending(false);
  };

  const anchored = !thread.anchor.unanchored && thread.anchor.quote.length > 0;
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
