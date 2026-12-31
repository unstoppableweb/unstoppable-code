'use client';

import {
  CheckStatusBadge,
  ReviewStatusBadge,
  TextLink,
  Surface,
} from '@canopy/ui-shared/components';
import { Badge } from '@canopy/ui-shared/primitives/Badge';
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  Stack,
  BusyLabel,
  Button,
  DelayedLoadingPlaceholder,
  ErrorBanner,
  Markdown,
  DocumentProse,
  Skeleton,
} from '@canopy/ui-shared/components';
import {
  AlertTriangle,
  Bot,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  History,
  ListChecks,
  MessageSquare,
  ShareIcon,
  Workflow,
} from '@canopy/ui-shared/icons/AppIcons';
import type {
  AgentSessionFeedItem,
  FeedItem,
  PipelineRunFeedItem,
  PlanApprovedFeedItem,
  PlanUpdatedFeedItem,
  PrMergedFeedItem,
  PrOpenedFeedItem,
  RunFailedFeedItem,
  RunSharedFeedItem,
  WorktreeSummaryHistoryEntry,
  WorktreeUpdatedFeedItem,
} from '@canopy/protocol';
import type { OrganizationMember } from '@canopy/protocol/settings/organization';
import { SettingsLink, useSettingsClient } from '../host';
import { getWorktreeSummaryHistory } from './team-api';
import {
  formatCostUsd,
  formatDurationMs,
  formatRelativeTime,
  formatTokens,
} from './feed-format';
import {
  FeedCardShell,
  MetaRow,
  PlanSharedCard,
  WorktreeStartedCard,
  type TypedCardProps,
} from './team-feed-card-shell';

// Web's `components/team/team-feed-cards` re-exports the provider from here.
export { FeedActorProfileLinksProvider } from './team-feed-card-shell';

/**
 * A pull request's check and review states as the shared badges, the ones
 * PR rows use elsewhere (Daniil, 2026-11-30). The feed sends GitHub's states
 * lower-cased (`passing`, `changes_requested`, ...). "None" draws nothing:
 * a PR with no checks or reviews yet has nothing to report.
 */
const FEED_CHECK_STATUS: Readonly<
  Record<string, 'success' | 'failure' | 'pending' | 'neutral'>
> = {
  passing: 'success',
  failing: 'failure',
  pending: 'pending',
  neutral: 'neutral',
};

const FEED_REVIEW_STATUS: Readonly<
  Record<string, 'approved' | 'changes-requested' | 'pending'>
> = {
  approved: 'approved',
  changes_requested: 'changes-requested',
  pending: 'pending',
};

function feedCheckStatus(
  status: string,
): 'success' | 'failure' | 'pending' | 'neutral' | undefined {
  return FEED_CHECK_STATUS[status];
}

function feedReviewStatus(
  status: string | null,
): 'approved' | 'changes-requested' | 'pending' | undefined {
  return status === null ? undefined : FEED_REVIEW_STATUS[status];
}

interface FeedItemCardProps {
  item: FeedItem;
  orgId: string;
  /** Highlight + scroll target when the card is the permalink anchor. */
  highlighted?: boolean;
  /**
   * The org member matching `item.actor.userId`, when resolvable. Drives the
   * avatar image + initials; `null`/absent falls back to the actor's
   * `displayName` (or `'?'`) so removed/unknown actors still render a placeholder.
   */
  member?: OrganizationMember | null;
}

/**
 * Dispatches a hydrated {@link FeedItem} to its per-type card. Every card shares
 * the {@link FeedCardShell} chrome (icon, title, attribution, relative time, and
 * a copy-permalink affordance) so the feed reads consistently.
 */
function FeedItemCardImpl({
  item,
  orgId,
  highlighted = false,
  member = null,
}: FeedItemCardProps): JSX.Element {
  switch (item.type) {
    case 'pr_opened':
      return (
        <PrOpenedCard
          item={item}
          orgId={orgId}
          highlighted={highlighted}
          member={member}
        />
      );
    case 'pr_merged':
      return (
        <PrMergedCard
          item={item}
          orgId={orgId}
          highlighted={highlighted}
          member={member}
        />
      );
    case 'plan_approved':
      return (
        <PlanApprovedCard
          item={item}
          orgId={orgId}
          highlighted={highlighted}
          member={member}
        />
      );
    case 'plan_shared':
      return (
        <PlanSharedCard
          item={item}
          orgId={orgId}
          highlighted={highlighted}
          member={member}
        />
      );
    case 'plan_updated':
      return (
        <PlanUpdatedCard
          item={item}
          orgId={orgId}
          highlighted={highlighted}
          member={member}
        />
      );
    case 'run_shared':
      return (
        <RunSharedCard
          item={item}
          orgId={orgId}
          highlighted={highlighted}
          member={member}
        />
      );
    case 'worktree_started':
      return (
        <WorktreeStartedCard
          item={item}
          orgId={orgId}
          highlighted={highlighted}
          member={member}
        />
      );
    case 'worktree_updated':
      return (
        <WorktreeUpdatedCard
          item={item}
          orgId={orgId}
          highlighted={highlighted}
          member={member}
        />
      );
    case 'agent_session':
      return (
        <AgentSessionCard
          item={item}
          orgId={orgId}
          highlighted={highlighted}
          member={member}
        />
      );
    case 'pipeline_run':
      return (
        <PipelineRunCard
          item={item}
          orgId={orgId}
          highlighted={highlighted}
          member={member}
        />
      );
    case 'run_failed':
      return (
        <RunFailedCard
          item={item}
          orgId={orgId}
          highlighted={highlighted}
          member={member}
        />
      );
  }
}

/**
 * `mergeLiveFeedItem` preserves the object reference of every unchanged item, so
 * a default shallow comparator lets settled cards bail out of re-render while the
 * live SSE stream rebuilds the list array. Only the changed row (and its inner
 * typed card and markdown body re-renders, instead of the whole visible feed.
 */
export const FeedItemCard = memo(FeedItemCardImpl);
FeedItemCard.displayName = 'FeedItemCard';

// Resolve the destination for a merged-PR plan chip. A shared plan takes
// precedence over an implemented plan; a plan with neither id renders as a
// plain, non-linked chip.
function planChipHref(item: PrMergedFeedItem): string | null {
  if (item.sharedPlanId) {
    return `/plans/${encodeURIComponent(item.sharedPlanId)}`;
  }
  if (item.planId) {
    return `/plans/implemented/${encodeURIComponent(item.planId)}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Per-type cards. The chrome and the plain cards live in
// `team-feed-card-shell`.
// ---------------------------------------------------------------------------

function PrOpenedCard({
  item,
  orgId,
  highlighted,
  member,
}: TypedCardProps<PrOpenedFeedItem>): JSX.Element {
  const checkStatus = feedCheckStatus(item.checkStatus);
  const reviewStatus = feedReviewStatus(item.reviewStatus);
  return (
    <FeedCardShell
      item={item}
      orgId={orgId}
      highlighted={highlighted}
      member={member}
      icon={<GitPullRequest size={16} />}
      title={
        <>
          opened a pull request in{' '}
          <span className="font-medium fg-primary">{item.repoName}</span>
        </>
      }
      externalLink={{ href: item.prUrl, label: `#${item.prNumber}` }}
    >
      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-0.5">
          <p className="font-medium fg-primary">{item.title}</p>
          {item.branchName && (
            <p className="truncate font-mono text-xs">{item.branchName}</p>
          )}
        </div>
        <MetaRow>
          {checkStatus !== undefined && (
            <CheckStatusBadge status={checkStatus} />
          )}
          {reviewStatus !== undefined && (
            <ReviewStatusBadge status={reviewStatus} />
          )}
          {item.hasConflicts && <Badge tone="danger">Conflicts</Badge>}
          {item.commentCount > 0 && (
            <span>
              {item.commentCount} comment{item.commentCount === 1 ? '' : 's'}
            </span>
          )}
        </MetaRow>
        {item.summary && <p>{item.summary}</p>}
      </div>
    </FeedCardShell>
  );
}

function PrMergedCard({
  item,
  orgId,
  highlighted,
  member,
}: TypedCardProps<PrMergedFeedItem>): JSX.Element {
  const cost = formatCostUsd(item.totalCostUsd);
  const tokens = formatTokens(item.totalTokens);
  const planHref = planChipHref(item);
  return (
    <FeedCardShell
      item={item}
      orgId={orgId}
      highlighted={highlighted}
      member={member}
      icon={<GitMerge size={16} />}
      title={
        <>
          merged a pull request in{' '}
          <span className="font-medium fg-primary">{item.repoName}</span>
        </>
      }
      externalLink={{ href: item.prUrl, label: `#${item.prNumber}` }}
    >
      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-0.5">
          <p className="font-medium fg-primary">{item.title}</p>
          {item.branchName && (
            <p className="truncate font-mono text-xs">{item.branchName}</p>
          )}
        </div>
        <MetaRow>
          {(item.additions !== null || item.deletions !== null) && (
            <span className="inline-flex gap-1">
              <span className="fg-success">+{item.additions ?? 0}</span>
              <span className="fg-destructive">−{item.deletions ?? 0}</span>
            </span>
          )}
          {item.changedFiles !== null && (
            <span>
              {item.changedFiles} file{item.changedFiles === 1 ? '' : 's'}
            </span>
          )}
          {cost && <span>{cost}</span>}
          {tokens && <span>{tokens} tokens</span>}
          {item.models.map((m) => (
            <span key={m}>{m}</span>
          ))}
          {item.planTitle &&
            (planHref ? (
              <SettingsLink href={planHref} className="hover:underline">
                <span className="inline-flex min-w-0">
                  <span className="max-w-64 truncate">
                    plan: {item.planTitle}
                  </span>
                </span>
              </SettingsLink>
            ) : (
              <span className="inline-flex min-w-0">
                <span className="max-w-64 truncate">
                  plan: {item.planTitle}
                </span>
              </span>
            ))}
        </MetaRow>
        {item.runUrl && (
          <TextLink
            href={item.runUrl}
            target="_blank"
            rel="noreferrer"
            size="xs"
            withIcon
            className="self-start"
          >
            View run
            <ExternalLink size={11} />
          </TextLink>
        )}
        {item.summary && <p>{item.summary}</p>}
      </div>
    </FeedCardShell>
  );
}

function PlanApprovedCard({
  item,
  orgId,
  highlighted,
  member,
}: TypedCardProps<PlanApprovedFeedItem>): JSX.Element {
  const reviewStatus = feedReviewStatus(item.reviewStatus);
  return (
    <FeedCardShell
      item={item}
      orgId={orgId}
      highlighted={highlighted}
      member={member}
      icon={<ListChecks size={16} />}
      title="started implementing a plan"
      internalLink={{
        href: `/plans/implemented/${encodeURIComponent(item.planId)}`,
        label: 'View plan',
      }}
    >
      <div className="flex flex-col gap-2">
        <p className="font-medium fg-primary">{item.title}</p>
        {(reviewStatus !== undefined || item.planVersion !== null) && (
          <MetaRow>
            {reviewStatus !== undefined && (
              <ReviewStatusBadge status={reviewStatus} />
            )}
            {item.planVersion !== null && <span>v{item.planVersion}</span>}
          </MetaRow>
        )}
      </div>
    </FeedCardShell>
  );
}

function PlanUpdatedCard({
  item,
  orgId,
  highlighted,
  member,
}: TypedCardProps<PlanUpdatedFeedItem>): JSX.Element {
  return (
    <FeedCardShell
      item={item}
      orgId={orgId}
      highlighted={highlighted}
      member={member}
      icon={<MessageSquare size={16} />}
      title="updated a shared plan"
      internalLink={{
        href: `/plans/${encodeURIComponent(item.sharedPlanId)}`,
        label: 'View plan',
      }}
    >
      <Stack gap="inline">
        <p className="font-medium fg-primary">{item.title}</p>
        {item.remoteRevisionNumber !== null && (
          <MetaRow>
            <span>revision {item.remoteRevisionNumber}</span>
          </MetaRow>
        )}
      </Stack>
    </FeedCardShell>
  );
}

function RunSharedCard({
  item,
  orgId,
  highlighted,
  member,
}: TypedCardProps<RunSharedFeedItem>): JSX.Element {
  const cost = formatCostUsd(item.totalCostUsd);
  return (
    <FeedCardShell
      item={item}
      orgId={orgId}
      highlighted={highlighted}
      member={member}
      icon={<ShareIcon size={16} />}
      title="shared a session"
      internalLink={{
        href: `/runs/${encodeURIComponent(item.sharedRunId)}`,
        label: 'View session',
      }}
    >
      <Stack gap="inline">
        <p className="font-medium fg-primary">{item.title}</p>
        <MetaRow>
          <span>
            {item.turnCount} turn{item.turnCount === 1 ? '' : 's'}
          </span>
          <Badge>{item.status}</Badge>
          {item.toolUseCount > 0 && (
            <span>
              {item.toolUseCount} tool call{item.toolUseCount === 1 ? '' : 's'}
            </span>
          )}
          {item.model && <span>{item.model}</span>}
          {cost && <span>{cost}</span>}
        </MetaRow>
      </Stack>
    </FeedCardShell>
  );
}

/**
 * The desktop flattens structured `WorktreeSummaryData` into a single string via
 * `mapWorktreeSummaryToText()` in `packages/desktop-shared/src/lib/telemetry-mapping.ts`,
 * which emits the title on the first line followed by the description + highlights.
 * We recover that structure by splitting on the first newline. If the desktop
 * serialization order ever changes, this split must change too.
 */
function splitWorktreeSummary(summary: string): {
  title: string;
  body: string;
} {
  const trimmed = summary.trim();
  const newlineIdx = trimmed.indexOf('\n');
  if (newlineIdx === -1) return { title: trimmed, body: '' };
  return {
    title: trimmed.slice(0, newlineIdx).trim(),
    body: trimmed.slice(newlineIdx + 1).trim(),
  };
}

function WorktreeUpdatedCard({
  item,
  orgId,
  highlighted,
  member,
}: TypedCardProps<WorktreeUpdatedFeedItem>): JSX.Element {
  const { title, body } = item.summary
    ? splitWorktreeSummary(item.summary)
    : { title: '', body: '' };

  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  // Parse markdown only when the body text changes, not when local
  // expanded/overflows state toggles (which still re-renders this card).
  const renderedBody = useMemo(() => <Markdown>{body}</Markdown>, [body]);

  useLayoutEffect(() => {
    const node = bodyRef.current;
    if (!node || !body) {
      setOverflows(false);
      return;
    }
    // Measure overflow while clamped so short summaries skip the toggle.
    if (!expanded) {
      setOverflows(node.scrollHeight > node.clientHeight + 1);
    }
  }, [body, expanded]);

  return (
    <FeedCardShell
      item={item}
      orgId={orgId}
      highlighted={highlighted}
      member={member}
      icon={<Bot size={16} />}
      title="updated a worktree"
    >
      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-col gap-1.5">
            <p className="truncate font-mono text-xs">{item.branchName}</p>
            {title && <p className="font-semibold fg-primary">{title}</p>}
          </div>
          {body && (
            <div className="flex flex-col gap-1">
              <DocumentProse
                variant="summary"
                ref={bodyRef}
                collapsed={!expanded}
              >
                {renderedBody}
              </DocumentProse>
              {(overflows || expanded) && (
                <div className="text-xs">
                  <Button
                    onClick={() => setExpanded((prev) => !prev)}
                    variant="link"
                    data-settings-control="link"
                  >
                    {expanded ? 'Show less' : 'Show more'}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
        {item.summary && (
          <WorktreeSummaryHistory orgId={orgId} itemId={item.id} />
        )}
      </div>
    </FeedCardShell>
  );
}

type SummaryHistoryStatus = 'idle' | 'loading' | 'loaded' | 'error';

/** Plain sample versions the history skeleton measures. */
const SAMPLE_HISTORY_ENTRIES: readonly WorktreeSummaryHistoryEntry[] = [
  {
    id: 'sample-history-1',
    summary: 'Fixed the checkout test\nWaits for the retry to settle.',
    generatedAt: '2026-01-01T12:00:00.000Z',
  },
  {
    id: 'sample-history-2',
    summary: 'Started the checkout fix\nAdded a failing test.',
    generatedAt: '2026-01-01T12:00:00.000Z',
  },
];

/** Earlier summary versions, newest first. */
function SummaryHistoryEntries({
  entries,
}: {
  entries: readonly WorktreeSummaryHistoryEntry[];
}): JSX.Element {
  return (
    <ol className="flex flex-col gap-3">
      {entries.map((entry) => {
        const { title, body } = splitWorktreeSummary(entry.summary);
        return (
          <li
            key={entry.id}
            data-testid="feed-summary-history-entry"
            className="flex flex-col gap-0.5"
          >
            <time
              dateTime={entry.generatedAt}
              className="text-2xs fg-secondary"
            >
              {formatRelativeTime(entry.generatedAt)}
            </time>
            {title && <p className="text-s font-medium fg-primary">{title}</p>}
            {body && (
              <p className="whitespace-pre-line text-xs fg-secondary line-clamp-4">
                {body}
              </p>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * On-demand "History" disclosure under a {@link WorktreeUpdatedCard}. The live
 * card advances in place, so the full snapshot timeline is fetched lazily the
 * first time the viewer expands it — keeping the feed page payload lean. Entries
 * arrive newest-first; each row reuses {@link splitWorktreeSummary} for the same
 * title/body split as the live card.
 */
function WorktreeSummaryHistory({
  orgId,
  itemId,
}: {
  orgId: string;
  itemId: string;
}): JSX.Element {
  const client = useSettingsClient();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<SummaryHistoryStatus>('idle');
  const [entries, setEntries] = useState<WorktreeSummaryHistoryEntry[]>([]);
  // Keyset cursor for the next page; null once the timeline is exhausted.
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  // Lightweight flag for a "Load more" fetch. Unlike the full-panel `'loading'`
  // status, this keeps the already-rendered entries visible while paging.
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  // Synchronous in-flight gate. `open`/`status` in the callback closure are
  // stale until React re-renders, so two fast clicks could both observe
  // `status === 'idle'` and start duplicate fetches. The ref is updated
  // synchronously and reset in `finally`, so a transient error still allows a
  // later retry. Shared with `loadMore` so a click cannot overlap the initial
  // fetch or another in-flight page.
  const fetchInFlightRef = useRef(false);

  const toggle = useCallback(async (): Promise<void> => {
    const next = !open;
    setOpen(next);
    if (!next) {
      // Clear any stale paging error so reopening starts in a clean state
      // while keeping the already-loaded entries intact.
      setLoadMoreFailed(false);
      return;
    }
    if (status !== 'idle' || fetchInFlightRef.current) {
      return;
    }
    fetchInFlightRef.current = true;
    setStatus('loading');
    try {
      const response = await getWorktreeSummaryHistory(client, orgId, itemId);
      setEntries(response.entries);
      setNextCursor(response.nextCursor);
      setStatus('loaded');
    } catch {
      setStatus('error');
    } finally {
      fetchInFlightRef.current = false;
    }
  }, [client, open, status, orgId, itemId]);

  const loadMore = useCallback(async (): Promise<void> => {
    if (
      status !== 'loaded' ||
      nextCursor === null ||
      fetchInFlightRef.current
    ) {
      return;
    }
    fetchInFlightRef.current = true;
    setLoadingMore(true);
    setLoadMoreFailed(false);
    try {
      const response = await getWorktreeSummaryHistory(client, orgId, itemId, {
        cursor: nextCursor,
      });
      setEntries((prev) => [...prev, ...response.entries]);
      setNextCursor(response.nextCursor);
    } catch {
      // Keep the already-loaded entries visible; surface a retryable message.
      setLoadMoreFailed(true);
    } finally {
      fetchInFlightRef.current = false;
      setLoadingMore(false);
    }
  }, [client, status, nextCursor, orgId, itemId]);

  return (
    <Stack gap="inline">
      <Button
        className="self-start"
        type="button"
        variant="secondary"
        size="compact"
        data-settings-control="disclosure"
        onClick={() => void toggle()}
        data-testid="feed-summary-history-toggle"
        aria-expanded={open}
      >
        <History size={12} />
        {open ? 'Hide history' : 'History'}
      </Button>
      {open && (
        <Surface
          data-testid="feed-summary-history-panel"
          variant="section"
          boundary="left"
          padding="nested-compact"
          gap="item"
        >
          {status === 'loading' && (
            <DelayedLoadingPlaceholder>
              <Skeleton
                loading
                label="Loading history"
                testId="settings-skeleton-table"
              >
                <SummaryHistoryEntries entries={SAMPLE_HISTORY_ENTRIES} />
              </Skeleton>
            </DelayedLoadingPlaceholder>
          )}
          {status === 'error' && (
            <ErrorBanner
              errorSource="worktree-summary-history-load"
              className=""
              error="Couldn't load history."
            />
          )}
          {status === 'loaded' && entries.length === 0 && (
            <p className="text-xs fg-secondary">No earlier versions.</p>
          )}
          {status === 'loaded' && entries.length > 0 && (
            <SummaryHistoryEntries entries={entries} />
          )}
          {status === 'loaded' && nextCursor !== null && (
            <Button
              variant="secondary"
              size="compact"
              onClick={() => void loadMore()}
              data-testid="feed-summary-history-load-more"
              disabled={loadingMore}
              aria-busy={loadingMore}
              aria-label="Load more history"
              className="self-start"
            >
              <BusyLabel busy={loadingMore}>Load more</BusyLabel>
            </Button>
          )}
          {status === 'loaded' && loadMoreFailed && (
            <div className="pt-2 empty:hidden">
              <ErrorBanner
                errorSource="worktree-summary-history-load-more"
                className=""
                error="Couldn't load more. Try again."
              />
            </div>
          )}
        </Surface>
      )}
    </Stack>
  );
}

function AgentSessionCard({
  item,
  orgId,
  highlighted,
  member,
}: TypedCardProps<AgentSessionFeedItem>): JSX.Element {
  const cost = formatCostUsd(item.totalCostUsd);
  return (
    <FeedCardShell
      item={item}
      orgId={orgId}
      highlighted={highlighted}
      member={member}
      icon={<Bot size={16} />}
      title="ran an agent session"
      // Set by the server only for an owner when the session has a shared
      // transcript (docs/organization-transcripts.md).
      internalLink={
        item.transcriptSessionId === undefined
          ? undefined
          : {
              href: `/organization/${orgId}/transcripts/sessions/${item.transcriptSessionId}`,
              label: 'View transcript',
            }
      }
    >
      <MetaRow>
        <span>
          {item.turnCount} turn{item.turnCount === 1 ? '' : 's'}
        </span>
        <Badge>{item.latestStatus}</Badge>
        {item.toolUseCount !== null && (
          <span>
            {item.toolUseCount} tool call{item.toolUseCount === 1 ? '' : 's'}
          </span>
        )}
        {item.latestModel && <span>{item.latestModel}</span>}
        {cost && <span>{cost}</span>}
      </MetaRow>
    </FeedCardShell>
  );
}

function PipelineRunCard({
  item,
  orgId,
  highlighted,
  member,
}: TypedCardProps<PipelineRunFeedItem>): JSX.Element {
  const duration = formatDurationMs(item.runDurationMs);
  return (
    <FeedCardShell
      item={item}
      orgId={orgId}
      highlighted={highlighted}
      member={member}
      icon={<Workflow size={16} />}
      title={
        <>
          ran workflow{' '}
          <span className="font-medium fg-primary">{item.pipelineName}</span>
        </>
      }
    >
      <MetaRow>
        <Badge>{item.status}</Badge>
        {duration && <span>{duration}</span>}
        {item.stepCount !== null && (
          <span>
            {item.stepCount} step{item.stepCount === 1 ? '' : 's'}
          </span>
        )}
        {item.agentStepCount !== null && item.agentStepCount > 0 && (
          <span>{item.agentStepCount} agent</span>
        )}
        {item.retryCount !== null && item.retryCount > 0 && (
          <span>
            {item.retryCount} retr{item.retryCount === 1 ? 'y' : 'ies'}
          </span>
        )}
      </MetaRow>
    </FeedCardShell>
  );
}

function RunFailedCard({
  item,
  orgId,
  highlighted,
  member,
}: TypedCardProps<RunFailedFeedItem>): JSX.Element {
  return (
    <FeedCardShell
      item={item}
      orgId={orgId}
      highlighted={highlighted}
      member={member}
      tone="danger"
      icon={<AlertTriangle size={16} />}
      title={
        <>
          had a run fail:{' '}
          <span className="font-medium fg-primary">{item.label}</span>
        </>
      }
    >
      <MetaRow>
        <Badge>{item.status}</Badge>
        {item.model && <span>{item.model}</span>}
      </MetaRow>
    </FeedCardShell>
  );
}
