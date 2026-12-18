'use client';

import { DocumentProse } from '@canopy/ui-shared/components/Markdown';
import {
  useCallback,
  useMemo,
  useState,
  type ComponentType,
  type JSX,
} from 'react';
import {
  Download,
  FileText,
  MessageSquare,
  MessageSquarePlus,
  MessagesSquare,
  RefreshCw,
} from 'lucide-react';
import { FileDiff } from '@canopy/ui-shared/icons/AppIcons';
import Link from 'next/link';
import {
  computeRemoteControlTurnOutcomes,
  getRemoteControlTurnOutcomeSteps,
} from '@canopy/app-state';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import type {
  SharedRunAuthor,
  SharedRunComment,
  SharedRunCommentThread,
  SharedRunDetail,
  SharedRunPlan,
  SharedRunRollup,
} from '@canopy/protocol/runs';
import { UnifiedDiffView } from '@canopy/ui-app';
import { TabBar, Surface } from '@canopy/ui-shared/components';
import {
  Markdown,
  Button,
  ChatAppNameProvider,
  PlanCommentComposer,
  PlanReviewComment,
  PlanReviewThread,
  TurnGroup,
  isToolDenial,
  resolveTurnCompletionStatus,
  type PlanReviewAuthor,
  type TurnTerminalStatus,
  ErrorBanner,
  EmptyStateRow,
} from '@canopy/ui-shared/components';
import { PLAN_MARKDOWN_OPTIONS } from '@canopy/ui-app/plan-markdown';
import { ChatMessageRenderer } from '@/components/remote-control/chat/message-renderer';
import { MemberAvatar } from '@/components/team/MemberAvatar';
import { useBrandOptional } from '@/components/brand-provider';
import { memberProfileHref } from '@/components/team/profile-links';
import {
  computeTurnElapsedMs,
  computeTurnSummary,
  groupRemoteControlMessagesIntoTurns,
  hasCollapsibleIntermediate,
} from '@/components/remote-control/chat/turn-grouping';
import {
  useRunSubscription,
  type RunSubscriptionState,
} from '@/lib/realtime/run-subscription';
import {
  createRunCommentThreadAction,
  refreshSharedRunDetailAction,
  replyToRunCommentThreadAction,
  setRunCommentThreadStatusAction,
  type RunCommentActionResult,
} from './actions';
import {
  buildRunPackage,
  formatRunCost,
  formatRunDuration,
  formatRunTokens,
  toRunMessageView,
} from './run-package';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Dot } from '@canopy/ui-shared/primitives/Badge';
import { useTwoFactorReload } from '@/hooks/use-two-factor-reload';

// Theme-aware prose container mirroring the shared chat/plan renderers so
// headings, lists, code, and dark mode all read correctly.

/** The run viewer's top-level sections, surfaced as tabs. */
type RunTab = 'plan' | 'transcript' | 'changes' | 'comments';

interface SharedRunViewProps {
  initialDetail: SharedRunDetail;
}

/**
 * Standalone shared-run view (CAN-396, comments in CAN-397). Renders the run's
 * rollup header, the session plan(s) for plan-vs-reality context, the
 * structured transcript (thinking / tool use / text), the run diff, and the
 * threaded review conversation, and lets the viewer download the whole run
 * package as JSON.
 *
 * Comments are server-authoritative: every mutation returns the full fresh
 * `SharedRunDetail`, which replaces local state wholesale. There is no merge
 * algorithm and no optimistic write.
 */
export function SharedRunView({
  initialDetail,
}: SharedRunViewProps): JSX.Element {
  // Detail is now mutable: comment writes and the refetch path both replace it
  // with the authoritative server copy. It never re-inits from props.
  const [detail, setDetail] = useState<SharedRunDetail>(initialDetail);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [newComment, setNewComment] = useState('');

  const runId = initialDetail.externalId;
  const reloadForTwoFactor = useTwoFactorReload();

  // Stable across renders (only touches state setters), so callbacks that close
  // over it — `refetch`, the per-message composer, child `onResult` — can
  // safely depend on it without being re-created every render.
  const applyResult = useCallback(
    (result: RunCommentActionResult): boolean => {
      if (result.ok && result.detail) {
        setDetail(result.detail);
        setError(null);
        return true;
      }
      // A pending two-factor proof (CAN-10454): reload, so the protected route
      // asks the viewer to verify instead of showing a stale run.
      if (result.twoFactorRequired === true) {
        reloadForTwoFactor();
        return false;
      }
      setError(result.error ?? "Couldn't add your comment.");
      return false;
    },
    [reloadForTwoFactor],
  );

  // Pull fresh authoritative detail through the durable read path. Drives both
  // the live `run.detail` subscription and the manual Refresh button.
  const refetch = useCallback(async (): Promise<void> => {
    const result = await refreshSharedRunDetailAction(runId);
    applyResult(result);
  }, [runId, applyResult]);

  // Live subscription: every `run.detail` signal (and each post-error reopen)
  // refetches. The realtime gate is dark until CAN-486, so the hook normally
  // reports `disabled` and the manual Refresh button is the real live path.
  const subscriptionState = useRunSubscription({
    runId,
    onSignal: () => void refetch(),
    onReconnect: () => void refetch(),
  });

  const download = useCallback((): void => {
    const pkg = buildRunPackage(detail, new Date().toISOString());
    const blob = new Blob([JSON.stringify(pkg, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `run-${detail.externalId}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    // Defer revocation: revoking the object URL synchronously right after
    // click() can cancel or corrupt the download in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }, [detail]);

  // A run's three sections read poorly stacked vertically, so surface them as
  // tabs. The transcript is the run's main artifact, so it leads and is the
  // default; the Plan tab only exists when the run captured plan(s); Changes
  // always exists. Each panel carries its own empty state.
  const hasPlans = detail.plans.length > 0;

  // Threads whose `message` anchor still resolves render inline in the
  // transcript, keyed by message id. Everything else — whole-run threads and
  // threads the server reconciled to `orphaned` (transcript truncation, the
  // `helper:` filter, a narrowed re-share) — lands in the Comments tab.
  // Orphaned threads are a NORMAL state, so they must surface, not vanish.
  //
  // Message-anchored threads are ALSO listed in the Comments tab. Rendering
  // them only inline made a thread anchored to an intermediate message
  // unreachable: intermediate blocks live inside a collapsed turn, so the
  // thread was invisible until the reader happened to expand that exact turn,
  // while the tab badge still counted it. The Comments tab is now the complete
  // index of every thread on the run.
  const {
    threadsByMessage,
    runLevelThreads,
    messageAnchoredThreads,
    openThreadCount,
  } = useMemo(() => {
    const byMessage = new Map<string, SharedRunCommentThread[]>();
    const runLevel: SharedRunCommentThread[] = [];
    const anchored: SharedRunCommentThread[] = [];
    for (const thread of detail.commentThreads) {
      if (
        thread.anchor.kind === 'message' &&
        thread.anchorState === 'matched'
      ) {
        anchored.push(thread);
        const existing = byMessage.get(thread.anchor.messageId);
        if (existing) {
          existing.push(thread);
        } else {
          byMessage.set(thread.anchor.messageId, [thread]);
        }
      } else {
        runLevel.push(thread);
      }
    }
    return {
      threadsByMessage: byMessage,
      runLevelThreads: runLevel,
      messageAnchoredThreads: anchored,
      openThreadCount: detail.commentThreads.filter((t) => t.status === 'open')
        .length,
    };
  }, [detail.commentThreads]);

  const tabs: ReadonlyArray<{
    key: RunTab;
    label: string;
    icon: ComponentType<{ size?: number }>;
  }> = [
    { key: 'transcript', label: 'Transcript', icon: MessagesSquare },
    ...(hasPlans
      ? [
          {
            key: 'plan' as const,
            label: detail.plans.length > 1 ? 'Plans' : 'Plan',
            icon: FileText,
          },
        ]
      : []),
    { key: 'changes', label: 'Changes', icon: FileDiff },
    {
      key: 'comments',
      // The label carries the open-thread count so unresolved feedback is
      // visible without opening the tab.
      label: openThreadCount > 0 ? `Comments (${openThreadCount})` : 'Comments',
      icon: MessageSquare,
    },
  ];
  const [activeTab, setActiveTab] = useState<RunTab>('transcript');
  // A refresh could (in theory) drop the plans a stale 'plan' tab pointed at;
  // fall back so the panel never renders blank against a hidden tab.
  const currentTab: RunTab =
    activeTab === 'plan' && !hasPlans ? 'transcript' : activeTab;

  const addRunComment = async (): Promise<void> => {
    const body = newComment.trim();
    if (body.length === 0 || pending) {
      return;
    }
    setPending(true);
    const result = await createRunCommentThreadAction(runId, body);
    if (applyResult(result)) {
      setNewComment('');
    }
    setPending(false);
  };

  return (
    <div
      className="mx-auto flex max-w-3xl flex-col gap-6 p-6"
      data-testid="shared-run-view"
    >
      <header className="flex flex-col gap-3" data-testid="run-header">
        <div className="flex items-start justify-between gap-4">
          {/* Title + byline form one cohesive block that wraps into the row's
              width — long share titles no longer truncate with an ellipsis. */}
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <Heading level={1} variant="page">
              {detail.title}
            </Heading>
            <RunByline
              author={detail.author}
              organizationId={detail.organizationId}
            />
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <RunLiveIndicator state={subscriptionState} />
            {/* Manual refresh is not optional: the realtime gate is dark until
                CAN-486, so this is the live path for comments today. */}
            <Button onClick={() => void refetch()} data-testid="run-refresh">
              <RefreshCw size={14} />
              Refresh
            </Button>
            {/* Download the run package (JSON) — pinned top-right. */}
            <Button
              variant="primary"
              onClick={download}
              data-testid="run-download"
            >
              <Download size={14} />
              Download
            </Button>
          </div>
        </div>
        <RunRollupChips rollup={detail.rollup} />
      </header>

      <TabBar
        items={tabs.map((t) => {
          const Icon = t.icon;
          return {
            id: t.key,
            label: t.label,
            icon: <Icon size={14} />,
            dataTestId: `run-tab-${t.key}`,
            tabId: `run-tab-${t.key}`,
            panelId: `run-panel-${t.key}`,
          };
        })}
        value={currentTab}
        onChange={(next): void => setActiveTab(next)}
        label="Run sections"
        scrollable
        dataTestId="run-tabs"
      />

      {currentTab === 'plan' && hasPlans && (
        <section
          className="flex flex-col gap-3"
          data-testid="run-plans"
          role="tabpanel"
          id="run-panel-plan"
          aria-labelledby="run-tab-plan"
        >
          {detail.plans.map((plan) => (
            <RunPlanCard key={plan.externalId} plan={plan} />
          ))}
        </section>
      )}

      {currentTab === 'transcript' && (
        <section
          className="flex flex-col gap-3"
          data-testid="run-transcript"
          role="tabpanel"
          id="run-panel-transcript"
          aria-labelledby="run-tab-transcript"
        >
          {detail.messages.length === 0 ? (
            <p className="text-s fg-secondary">
              No transcript was captured for this run.
            </p>
          ) : (
            <RunTranscript
              messages={detail.messages}
              runId={runId}
              threadsByMessage={threadsByMessage}
              viewerUserId={detail.viewerUserId}
              onResult={applyResult}
            />
          )}
        </section>
      )}

      {currentTab === 'changes' && (
        <section
          className="flex flex-col gap-3"
          data-testid="run-diff"
          role="tabpanel"
          id="run-panel-changes"
          aria-labelledby="run-tab-changes"
        >
          <UnifiedDiffView
            patch={detail.diff}
            emptyState={
              <p className="text-s fg-secondary">
                This run made no file changes.
              </p>
            }
          />
        </section>
      )}

      {currentTab === 'comments' && (
        <section
          className="flex flex-col gap-3"
          data-testid="run-comments"
          role="tabpanel"
          id="run-panel-comments"
          aria-labelledby="run-tab-comments"
        >
          {runLevelThreads.length === 0 ? (
            <EmptyStateRow title="No comments on the whole run yet. Comment on a specific message from the Transcript tab, or leave general feedback below." />
          ) : (
            runLevelThreads.map((thread) => (
              <RunCommentThreadCard
                key={thread.id}
                runId={runId}
                thread={thread}
                viewerUserId={detail.viewerUserId}
                onResult={applyResult}
              />
            ))
          )}

          {messageAnchoredThreads.length > 0 && (
            <div
              className="flex flex-col gap-3"
              data-testid="run-comments-message-anchored"
            >
              <p className="text-s font-medium fg-primary">
                On specific messages
              </p>
              <p className="text-s fg-secondary">
                These also appear inline in the Transcript tab, where the turn
                they belong to may be collapsed.
              </p>
              {messageAnchoredThreads.map((thread) => (
                <RunCommentThreadCard
                  key={thread.id}
                  runId={runId}
                  thread={thread}
                  viewerUserId={detail.viewerUserId}
                  onResult={applyResult}
                />
              ))}
            </div>
          )}

          <Surface gap="inline" variant="base" corner="16" padding="default">
            <p className="text-s font-medium fg-primary">Add a comment</p>
            <PlanCommentComposer
              value={newComment}
              onChange={setNewComment}
              onSubmit={() => void addRunComment()}
              submitLabel="Comment"
              submitDisabled={pending || newComment.trim().length === 0}
              inputTestId="run-new-comment-input"
              submitTestId="run-add-comment"
              placeholder="Leave feedback on this run… (Enter to send, Shift+Enter for a new line)"
            />
          </Surface>
        </section>
      )}

      <ErrorBanner
        errorSource="run-comment-error"
        className=""
        error={error}
        testId="run-comment-error"
      />
    </div>
  );
}

interface RunLiveIndicatorProps {
  state: RunSubscriptionState;
}

/**
 * Minimal live/reconnecting status dot for the run header (CAN-397), matching
 * the plan viewer's indicator: green when the stream is open, a pulsing amber
 * while (re)connecting, and gray when the stream is gated off — which is the
 * expected state today, with the adjacent Refresh button as the fallback.
 */
function RunLiveIndicator({ state }: RunLiveIndicatorProps): JSX.Element {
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
      data-testid="run-live-indicator"
      data-state={state}
      title={label}
      className="inline-flex items-center gap-1.5 text-xs fg-secondary"
    >
      <Dot tone={dotTone} pulse={state === 'connecting'} />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/**
 * Project a wire comment author into the shared `PlanReviewAuthor` shape. Run
 * comments are always authored by an authenticated principal (there is no
 * agent/remote kind), so `kind` is always `'user'`; a deleted author row
 * arrives with an empty `userId` and renders as an unresolvable name rather
 * than dropping the comment.
 */
function toReviewAuthor(
  comment: SharedRunComment,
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

interface RunCommentThreadCardProps {
  runId: string;
  thread: SharedRunCommentThread;
  viewerUserId: string | null;
  onResult: (result: RunCommentActionResult) => boolean;
  /** Rendered inline under a transcript message rather than in the tab. */
  compact?: boolean;
}

/**
 * One review conversation on a run: the shared `PlanReviewThread` card with a
 * reply composer and a Resolve/Reopen secondary action. Every mutation swaps in
 * the server's fresh detail through `onResult`; nothing is applied optimistically.
 */
function RunCommentThreadCard({
  runId,
  thread,
  viewerUserId,
  onResult,
  compact = false,
}: RunCommentThreadCardProps): JSX.Element {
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
    const result = await replyToRunCommentThreadAction(runId, thread.id, body);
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
    const result = await setRunCommentThreadStatusAction(
      runId,
      thread.id,
      next,
    );
    if (onResult(result)) {
      // Collapse on resolve, expand on reopen.
      setCollapsed(next === 'resolved');
    }
    setPending(false);
  };

  // Header reference: an orphaned message anchor is called out explicitly (the
  // anchored message is no longer in the assembled transcript, which is an
  // expected outcome of truncation or a narrowed re-share, not an error).
  // Otherwise a collapsed card shows a snippet of the first comment.
  const reference =
    thread.anchor.kind === 'message' && thread.anchorState === 'orphaned'
      ? {
          text: 'Anchored message is no longer in this transcript',
          outdated: true,
        }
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
        'data-collapsed': String(collapsed),
      }}
      status={thread.status}
      commentCount={thread.comments.length}
      reference={reference}
      collapsed={collapsed}
      compact={compact}
      onToggleCollapsed={() => setCollapsed((value) => !value)}
      footer={
        <PlanCommentComposer
          value={reply}
          onChange={setReply}
          onSubmit={() => void submitReply()}
          submitLabel="Reply"
          compact={compact}
          submitDisabled={pending || reply.trim().length === 0}
          inputTestId="run-reply-input"
          submitTestId="run-reply-submit"
          secondaryAction={{
            label: thread.status === 'resolved' ? 'Reopen' : 'Resolve',
            onClick: () => void toggleStatus(),
            dataTestId: 'run-resolve-toggle',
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
          compact={compact}
        >
          <DocumentProse>
            <Markdown options={PLAN_MARKDOWN_OPTIONS}>{comment.body}</Markdown>
          </DocumentProse>
        </PlanReviewComment>
      ))}
    </PlanReviewThread>
  );
}

interface CommentableMessageProps {
  message: RemoteControlChatMessage;
  runId: string;
  threads: SharedRunCommentThread[];
  viewerUserId: string | null;
  onResult: (result: RunCommentActionResult) => boolean;
}

/**
 * A transcript message wrapped in a hover container that exposes a "Comment"
 * affordance and renders the threads anchored to that message directly beneath
 * it. The anchor is `RemoteControlChatMessage.messageId`, treated as OPAQUE — nothing
 * here parses its `turnExternalId:` prefix.
 */
function CommentableMessage({
  message,
  runId,
  threads,
  viewerUserId,
  onResult,
}: CommentableMessageProps): JSX.Element {
  const [composerOpen, setComposerOpen] = useState(false);
  const [body, setBody] = useState('');
  const [pending, setPending] = useState(false);

  const submit = async (): Promise<void> => {
    const trimmed = body.trim();
    if (trimmed.length === 0 || pending) {
      return;
    }
    setPending(true);
    const result = await createRunCommentThreadAction(runId, trimmed, {
      kind: 'message',
      messageId: message.messageId,
    });
    if (onResult(result)) {
      setBody('');
      setComposerOpen(false);
    }
    setPending(false);
  };

  return (
    <div
      className="group/message relative"
      data-testid="run-commentable-message"
      data-message-id={message.messageId}
    >
      <ChatMessageRenderer message={toRunMessageView(message)} />

      {/* Revealed on hover/focus-within so the transcript stays uncluttered;
          `focus-within` keeps it reachable by keyboard. */}
      {!composerOpen && (
        <span className="absolute top-1 right-1 opacity-0 transition-opacity group-focus-within/message:opacity-100 group-hover/message:opacity-100">
          <Button
            size="compact"
            onClick={() => setComposerOpen(true)}
            data-testid="run-message-comment"
            aria-label="Comment on this message"
          >
            <MessageSquarePlus size={13} />
            Comment
          </Button>
        </span>
      )}

      {composerOpen && (
        <div className="pt-2" data-testid="run-message-composer">
          <PlanCommentComposer
            value={body}
            onChange={setBody}
            onSubmit={() => void submit()}
            submitLabel="Comment"
            compact
            autoFocus
            submitDisabled={pending || body.trim().length === 0}
            inputTestId="run-message-comment-input"
            submitTestId="run-message-comment-submit"
            placeholder="Comment on this message… (Enter to send, Shift+Enter for a new line)"
            secondaryAction={{
              label: 'Cancel',
              onClick: () => {
                setComposerOpen(false);
                setBody('');
              },
              dataTestId: 'run-message-comment-cancel',
            }}
          />
        </div>
      )}

      {threads.length > 0 && (
        <div
          className="pt-2 flex flex-col gap-2"
          data-testid="run-message-threads"
        >
          {threads.map((thread) => (
            <RunCommentThreadCard
              key={thread.id}
              runId={runId}
              thread={thread}
              viewerUserId={viewerUserId}
              onResult={onResult}
              compact
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Author byline with an avatar, linked to the author's org member profile when
 * the run is org-scoped and the author resolved (mirrors the desktop/feed
 * clickable actor bylines).
 */
function RunByline({
  author,
  organizationId,
}: {
  author: SharedRunAuthor;
  organizationId: string | null;
}): JSX.Element {
  const hasName = author.name.length > 0;
  const avatar = (
    <MemberAvatar
      name={hasName ? author.name : '?'}
      image={author.image}
      size="sm"
    />
  );
  if (organizationId !== null && author.userId !== null && hasName) {
    return (
      <Link
        href={memberProfileHref(organizationId, author.userId)}
        data-testid="run-author-link"
        className="inline-flex items-center gap-2 text-s fg-secondary transition-colors hover:fg-primary"
      >
        {avatar}
        <span>
          Shared by{' '}
          <span className="font-medium fg-primary">{author.name}</span>
        </span>
      </Link>
    );
  }
  return (
    <span
      className="inline-flex items-center gap-2 text-s fg-secondary"
      data-testid="run-author"
    >
      {avatar}
      <span>{hasName ? `Shared by ${author.name}` : 'Shared run'}</span>
    </span>
  );
}

interface RunTranscriptProps {
  messages: RemoteControlChatMessage[];
  runId: string;
  /** Threads whose `message` anchor resolved, keyed by `messageId`. */
  threadsByMessage: Map<string, SharedRunCommentThread[]>;
  viewerUserId: string | null;
  onResult: (result: RunCommentActionResult) => boolean;
}

/**
 * Grouped transcript: mirrors the desktop chat rendering by folding each turn's
 * intermediate thinking/tool activity behind a collapsed summary chip row
 * (`TurnGroup` + `CollapsedTurnSummary`), with the user prompt above and the
 * final answer below. Every message is settled, so nothing animates.
 *
 * Each message is individually commentable (CAN-397): a reviewer wants to
 * respond to *this tool call*, so the anchor is the message, not the turn.
 */
function RunTranscript({
  messages,
  runId,
  threadsByMessage,
  viewerUserId,
  onResult,
}: RunTranscriptProps): JSX.Element {
  const appName = useBrandOptional()?.displayName;
  const turns = groupRemoteControlMessagesIntoTurns(messages);
  const renderMessage = (message: RemoteControlChatMessage): JSX.Element => (
    <CommentableMessage
      key={message.messageId}
      message={message}
      runId={runId}
      threads={threadsByMessage.get(message.messageId) ?? []}
      viewerUserId={viewerUserId}
      onResult={onResult}
    />
  );
  return (
    <ChatAppNameProvider value={appName}>
      <div className="flex flex-col gap-4" data-testid="run-transcript-turns">
        {turns.map((turn, i) => {
          // Only collapse when there's real content (thinking/tools/text); a
          // turn-timer-only intermediate would otherwise render an empty panel.
          const hasIntermediate = hasCollapsibleIntermediate(turn.intermediate);
          // Failed steps among the folded ones; results may trail into the
          // final messages. Shared runs carry no safety receipts, so a denial
          // is recognized by its text.
          const turnResults = hasIntermediate
            ? [...turn.intermediate, ...turn.final]
            : [];
          const intermediateOutcomes = hasIntermediate
            ? computeRemoteControlTurnOutcomes(
                turn.intermediate,
                turnResults,
                undefined,
                isToolDenial,
              )
            : undefined;
          let recordedEnd: TurnTerminalStatus | undefined;
          for (const message of [...turn.intermediate, ...turn.final]) {
            for (const part of message.parts ?? []) {
              const data = part.data;
              if (
                part.kind === 'turn_timer' &&
                typeof data === 'object' &&
                data !== null &&
                'completedAt' in data &&
                typeof data.completedAt === 'number' &&
                'endReason' in data &&
                (data.endReason === 'failed' ||
                  data.endReason === 'cancelled' ||
                  data.endReason === 'interrupted')
              )
                recordedEnd = data.endReason;
            }
          }
          return (
            <TurnGroup
              key={turn.user?.messageId ?? `turn-${i}`}
              dataTestId="run-transcript-turn"
              userBubble={turn.user ? renderMessage(turn.user) : null}
              intermediateBlocks={
                hasIntermediate
                  ? turn.intermediate.map(renderMessage)
                  : undefined
              }
              intermediateSummary={
                hasIntermediate
                  ? computeTurnSummary(turn.intermediate)
                  : undefined
              }
              // Elapsed time alongside the step count, so the collapsed row reads
              // "4 steps · 12s" rather than a bare count. Read from the turn's own
              // completed `turn_timer` parts; `undefined` where the transcript
              // carries none, which renders no time rather than a zero.
              intermediateElapsedMs={
                hasIntermediate
                  ? computeTurnElapsedMs(turn.intermediate)
                  : undefined
              }
              intermediateOutcomes={intermediateOutcomes}
              completionStatus={resolveTurnCompletionStatus({
                settled: true,
                recorded: recordedEnd,
                outcomes: intermediateOutcomes,
              })}
              // The tooltip names them; this page has no row reveal, so the
              // outcome doesn't jump. Only a turn with outcomes has any to name.
              intermediateOutcomeSteps={
                intermediateOutcomes &&
                (intermediateOutcomes.blocked > 0 ||
                  intermediateOutcomes.failed > 0 ||
                  intermediateOutcomes.interrupted > 0)
                  ? getRemoteControlTurnOutcomeSteps(
                      turn.intermediate,
                      turnResults,
                      undefined,
                      isToolDenial,
                    )
                  : undefined
              }
              finalBlocks={turn.final.map(renderMessage)}
            />
          );
        })}
      </div>
    </ChatAppNameProvider>
  );
}

interface RunRollupChipsProps {
  rollup: SharedRunRollup;
}

function RunRollupChips({ rollup }: RunRollupChipsProps): JSX.Element {
  const duration = formatRunDuration(rollup.durationMs);
  const providerLabel = rollup.model
    ? `${rollup.provider} · ${rollup.model}`
    : rollup.provider;
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="run-rollup">
      <RollupStat label="Model" value={providerLabel} />
      <RollupStat label="Status" value={rollup.status} />
      <RollupStat label="Cost" value={formatRunCost(rollup.totalCostUsd)} />
      <RollupStat label="Input" value={formatRunTokens(rollup.inputTokens)} />
      <RollupStat label="Output" value={formatRunTokens(rollup.outputTokens)} />
      <RollupStat
        label="Cache read"
        value={formatRunTokens(rollup.cacheReadInputTokens)}
      />
      <RollupStat label="Tools" value={String(rollup.toolUseCount)} />
      <RollupStat label="Turns" value={String(rollup.turnCount)} />
      {duration && <RollupStat label="Duration" value={duration} />}
    </div>
  );
}

interface RollupStatProps {
  label: string;
  value: string;
}

function RollupStat({ label, value }: RollupStatProps): JSX.Element {
  return (
    <Surface
      as="span"
      variant="base"
      corner="8"
      className="inline-flex"
      data-testid="run-rollup-chip"
    >
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs fg-primary">
        <span className="fg-secondary">{label}</span>
        <span className="font-medium">{value}</span>
      </span>
    </Surface>
  );
}

interface RunPlanCardProps {
  plan: SharedRunPlan;
}

function RunPlanCard({ plan }: RunPlanCardProps): JSX.Element {
  return (
    <Surface
      gap="inline"
      as="section"
      variant="base"
      corner="16"
      padding="default"
      data-testid="run-plan"
    >
      <div className="flex items-center justify-between gap-3">
        <Heading level={3} variant="title" truncate className="min-w-0">
          {plan.title}
        </Heading>
        <span className="shrink-0 text-xs fg-secondary">
          {plan.reviewStatus}
          {plan.planVersion !== undefined ? ` · v${plan.planVersion}` : ''}
        </span>
      </div>
      <DocumentProse data-testid="run-plan-content">
        <Markdown options={PLAN_MARKDOWN_OPTIONS}>{plan.content}</Markdown>
      </DocumentProse>
    </Surface>
  );
}
