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
import { PageHeader, TabBar, Surface } from '@canopy/ui-shared/components';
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
import { commentSave } from '@/lib/shared-resources/comment-save';

const createThread = commentSave(createRunCommentThreadAction);
const replyToThread = commentSave(replyToRunCommentThreadAction);
const setThreadStatus = commentSave(setRunCommentThreadStatusAction);

type RunTab = 'plan' | 'transcript' | 'changes' | 'comments';

interface SharedRunViewProps {
  initialDetail: SharedRunDetail;
}

export function SharedRunView({
  initialDetail,
}: SharedRunViewProps): JSX.Element {
  const [detail, setDetail] = useState<SharedRunDetail>(initialDetail);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [newComment, setNewComment] = useState('');

  const runId = initialDetail.externalId;
  const reloadForTwoFactor = useTwoFactorReload();

  const applyResult = useCallback(
    (result: RunCommentActionResult): boolean => {
      if (result.ok && result.detail) {
        setDetail(result.detail);
        setError(null);
        return true;
      }
      if (result.twoFactorRequired === true) {
        reloadForTwoFactor();
        return false;
      }
      setError(result.error ?? "Couldn't add your comment.");
      return false;
    },
    [reloadForTwoFactor],
  );

  const refetch = useCallback(async (): Promise<void> => {
    const result = await refreshSharedRunDetailAction(runId);
    applyResult(result);
  }, [runId, applyResult]);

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
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }, [detail]);

  const hasPlans = detail.plans.length > 0;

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
      label: openThreadCount > 0 ? `Comments (${openThreadCount})` : 'Comments',
      icon: MessageSquare,
    },
  ];
  const [activeTab, setActiveTab] = useState<RunTab>('transcript');
  const currentTab: RunTab =
    activeTab === 'plan' && !hasPlans ? 'transcript' : activeTab;

  const addRunComment = async (): Promise<void> => {
    const body = newComment.trim();
    if (body.length === 0 || pending) {
      return;
    }
    setPending(true);
    const result = await createThread(runId, body);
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
      <div className="flex flex-col gap-3" data-testid="run-header">
        <PageHeader
          title={detail.title}
          description={
            <RunByline
              author={detail.author}
              organizationId={detail.organizationId}
            />
          }
          inset="none"
          actions={
            <>
              <RunLiveIndicator state={subscriptionState} />
              <Button onClick={() => void refetch()} data-testid="run-refresh">
                <RefreshCw size={14} />
                Refresh
              </Button>
              <Button
                variant="primary"
                onClick={download}
                data-testid="run-download"
              >
                <Download size={14} />
                Download
              </Button>
            </>
          }
          tabs={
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
          }
        />
        <RunRollupChips rollup={detail.rollup} />
      </div>

      <ErrorBanner
        errorSource="run-comment-error"
        className="sticky top-4 z-10"
        error={error}
        testId="run-comment-error"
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
    </div>
  );
}

interface RunLiveIndicatorProps {
  state: RunSubscriptionState;
}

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
  compact?: boolean;
}

function RunCommentThreadCard({
  runId,
  thread,
  viewerUserId,
  onResult,
  compact = false,
}: RunCommentThreadCardProps): JSX.Element {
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
    const result = await replyToThread(runId, thread.id, body);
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
    const result = await setThreadStatus(runId, thread.id, next);
    if (onResult(result)) {
      setCollapsed(next === 'resolved');
    }
    setPending(false);
  };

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
    const result = await createThread(runId, trimmed, {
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
        className="focus-ring focus-ring-inset inline-flex items-center gap-2 rounded-sm text-s fg-secondary transition-colors hover:fg-primary"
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
  threadsByMessage: Map<string, SharedRunCommentThread[]>;
  viewerUserId: string | null;
  onResult: (result: RunCommentActionResult) => boolean;
}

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
          const hasIntermediate = hasCollapsibleIntermediate(turn.intermediate);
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
