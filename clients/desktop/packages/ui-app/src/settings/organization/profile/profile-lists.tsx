'use client';

import type { JSX } from 'react';
import {
  Bot,
  FileText,
  ListChecks,
  Workflow,
} from '@canopy/ui-shared/icons/AppIcons';
import { Heading, Skeleton, Surface } from '@canopy/ui-shared/components';
import type {
  ApprovedPlanSummary,
  SharedPlanSummary,
} from '@canopy/protocol/plans';
import type { SharedRunSummary } from '@canopy/protocol/runs';
import type { DigestArchiveItem } from '@canopy/protocol/settings';
import {
  formatApprovedPlanMeta,
  formatPlanDate,
} from '@canopy/protocol/settings/plan-display';
import type { TelemetryExpensiveRun } from '@canopy/protocol/telemetry';
import { SettingsLink, useSettingsPrivacy } from '../../host';
import { DigestList } from '../../digests/digest-list';
import { formatCostUsd } from '../feed-format';
import { joinClassNames } from '../join-class-names';
import { MostExpensiveRuns } from '../statistics/MostExpensiveRuns';
import { UsageRangeSelect } from './UsageRangeSelect';

/*
 * The member profile tabs' lists and their loading states, without data
 * reads, kept apart from the tab sections so the route's loading body draws
 * the same lists with the same sample rows without loading the sections.
 * Each `*Skeleton` is the real list with plain sample rows inside `Skeleton`.
 */

const SAMPLE_TIME = '2026-01-01T12:00:00.000Z';

// ---------------------------------------------------------------------------
// Shared sessions.
// ---------------------------------------------------------------------------

/** Plain sample rows the loading skeleton measures. */
const SAMPLE_RUNS: readonly SharedRunSummary[] = [
  {
    id: 'sample-run-1',
    title: 'Fix the checkout test',
    shareScope: 'organization',
    status: 'completed',
    provider: 'claude',
    model: null,
    turnCount: 3,
    toolUseCount: 0,
    totalCostUsd: null,
    durationMs: null,
    createdAt: SAMPLE_TIME,
    updatedAt: SAMPLE_TIME,
  },
  {
    id: 'sample-run-2',
    title: 'Clean up billing',
    shareScope: 'organization',
    status: 'completed',
    provider: 'claude',
    model: null,
    turnCount: 2,
    toolUseCount: 0,
    totalCostUsd: null,
    durationMs: null,
    createdAt: SAMPLE_TIME,
    updatedAt: SAMPLE_TIME,
  },
];

/** The shared sessions, each linking to the run viewer. */
export function SharedRunList({
  runs,
}: {
  readonly runs: readonly SharedRunSummary[];
}): JSX.Element {
  return (
    <ul className="flex flex-col gap-2" data-testid="profile-sessions-list">
      {runs.map((run) => {
        const updated = formatPlanDate(run.updatedAt);
        const cost = formatCostUsd(run.totalCostUsd);
        const meta = [
          run.status,
          `${run.turnCount} turn${run.turnCount === 1 ? '' : 's'}`,
          ...(cost ? [cost] : []),
          ...(updated ? [`Updated ${updated}`] : []),
        ].join(' · ');
        return (
          <li key={run.id}>
            <SettingsLink
              href={`/runs/${encodeURIComponent(run.id)}`}
              data-testid="profile-session-row"
              className="flex items-start gap-3 rounded-xl bg-card p-4 shadow-sm transition-colors hover:bg-secondary/40"
            >
              <span className="mt-0.5 shrink-0 fg-accent">
                <Bot size={18} aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-s font-medium fg-primary">
                  {run.title}
                </span>
                <span className="mt-0.5 block truncate text-xs fg-secondary">
                  {meta}
                </span>
              </span>
            </SettingsLink>
          </li>
        );
      })}
    </ul>
  );
}

export function SharedRunsSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Loading sessions" testId="settings-skeleton-list">
      <SharedRunList runs={SAMPLE_RUNS} />
    </Skeleton>
  );
}

// ---------------------------------------------------------------------------
// Most expensive sessions.
// ---------------------------------------------------------------------------

/** A plain sample run: a short label, no tokens and no pull request. */
function sampleExpensiveRun(
  sessionId: string,
  label: string,
): TelemetryExpensiveRun {
  return {
    sessionId,
    turnCount: 3,
    label,
    provider: 'claude',
    model: null,
    totalCostUsd: 1,
    startedAtIso: SAMPLE_TIME,
    worktreeId: sessionId,
    branchName: 'main',
    prUrl: null,
    authorName: 'Sample',
    status: 'SUCCESS',
    eventType: 'WORKTREE_CHAT',
    durationMs: null,
    inputTokens: 0,
    outputTokens: 0,
  };
}

/** Plain sample rows the loading skeleton measures. */
const SAMPLE_EXPENSIVE_RUNS: readonly TelemetryExpensiveRun[] = [
  sampleExpensiveRun('sample-run-1', 'Fix the checkout test'),
  sampleExpensiveRun('sample-run-2', 'Clean up billing'),
];

/** The most expensive sessions' heading, with the range it covers. */
export function ProfileRunsHeading({
  rangeMs,
  onRangeChange,
}: {
  readonly rangeMs: number;
  readonly onRangeChange: (ms: number) => void;
}): JSX.Element {
  return (
    <div className="flex items-end justify-between gap-3">
      <Heading level={2} variant="title">
        Most expensive sessions
      </Heading>
      <UsageRangeSelect
        rangeMs={rangeMs}
        onChange={onRangeChange}
        testId="profile-runs-range"
      />
    </div>
  );
}

/** What the Sessions tab shows for runs when the viewer can't see usage. */
export function ProfileRunsRestricted({
  memberName,
}: {
  readonly memberName: string;
}): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  return (
    <Surface variant="dashed">
      <p
        className={joinClassNames(
          'px-4 py-12 text-center text-s fg-secondary',
          blockClassName,
        )}
        data-testid="profile-runs-stats-hidden"
      >
        Usage statistics for {memberName} are restricted by this team&apos;s
        settings.
      </p>
    </Surface>
  );
}

export function ExpensiveRunsSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Loading sessions" testId="settings-skeleton-list">
      <Surface variant="elevated" corner="16" padding="default">
        <MostExpensiveRuns runs={SAMPLE_EXPENSIVE_RUNS} />
      </Surface>
    </Skeleton>
  );
}

// ---------------------------------------------------------------------------
// Shared plans.
// ---------------------------------------------------------------------------

/** The fields a plan row shows. */
export type PlanRowItem = Pick<
  SharedPlanSummary,
  'id' | 'title' | 'updatedAt' | 'repositories'
>;

/** Plain sample rows the loading skeleton measures. */
const SAMPLE_PLANS: readonly PlanRowItem[] = [
  {
    id: 'sample-plan-1',
    title: 'Checkout retry fix',
    updatedAt: SAMPLE_TIME,
    repositories: [],
  },
  {
    id: 'sample-plan-2',
    title: 'Billing page cleanup',
    updatedAt: SAMPLE_TIME,
    repositories: [],
  },
];

/** The shared plans, each linking to its plan page. */
export function PlanList({
  plans,
}: {
  readonly plans: readonly PlanRowItem[];
}): JSX.Element {
  return (
    <ul className="flex flex-col gap-2" data-testid="profile-plans-list">
      {plans.map((plan) => {
        const updated = formatPlanDate(plan.updatedAt);
        const repoNames = plan.repositories
          .map((repo) => repo.repoName)
          .filter((name): name is string => Boolean(name));
        return (
          <li key={plan.id}>
            <SettingsLink
              href={`/plans/${encodeURIComponent(plan.id)}`}
              data-testid="profile-plan-row"
              className="flex items-start gap-3 rounded-xl bg-card p-4 shadow-sm transition-colors hover:bg-secondary/40"
            >
              <span className="mt-0.5 shrink-0 fg-accent">
                <FileText size={18} aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-s font-medium fg-primary">
                  {plan.title}
                </span>
                <span className="mt-0.5 block truncate text-xs fg-secondary">
                  {repoNames.length > 0
                    ? repoNames.join(', ')
                    : 'No repository'}
                  {updated ? ` · Updated ${updated}` : ''}
                </span>
              </span>
            </SettingsLink>
          </li>
        );
      })}
    </ul>
  );
}

export function SharedPlansSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Loading plans" testId="settings-skeleton-list">
      <PlanList plans={SAMPLE_PLANS} />
    </Skeleton>
  );
}

// ---------------------------------------------------------------------------
// Implemented plans.
// ---------------------------------------------------------------------------

/** Plain sample rows the loading skeleton measures. */
const SAMPLE_APPROVED_PLANS: readonly ApprovedPlanSummary[] = [
  {
    id: 'sample-approved-plan-1',
    title: 'Checkout retry fix',
    reviewStatus: null,
    planVersion: 1,
    implementationStartedAt: SAMPLE_TIME,
    updatedAt: SAMPLE_TIME,
  },
  {
    id: 'sample-approved-plan-2',
    title: 'Billing page cleanup',
    reviewStatus: null,
    planVersion: 1,
    implementationStartedAt: SAMPLE_TIME,
    updatedAt: SAMPLE_TIME,
  },
];

/** The approved plans, each linking to its read-only viewer. */
export function ApprovedPlanList({
  plans,
}: {
  readonly plans: readonly ApprovedPlanSummary[];
}): JSX.Element {
  return (
    <ul
      className="flex flex-col gap-2"
      data-testid="profile-approved-plans-list"
    >
      {plans.map((plan) => {
        const meta = formatApprovedPlanMeta(plan);
        return (
          <li key={plan.id}>
            <SettingsLink
              href={`/plans/implemented/${encodeURIComponent(plan.id)}`}
              data-testid="profile-approved-plan-row"
              className="flex items-start gap-3 rounded-xl bg-card p-4 shadow-sm transition-colors hover:bg-secondary/40"
            >
              <span className="mt-0.5 shrink-0 fg-accent">
                <ListChecks size={18} aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-s font-medium fg-primary">
                  {plan.title}
                </span>
                {meta.length > 0 && (
                  <span className="mt-0.5 block truncate text-xs fg-secondary">
                    {meta.join(' · ')}
                  </span>
                )}
              </span>
            </SettingsLink>
          </li>
        );
      })}
    </ul>
  );
}

export function ApprovedPlansSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading approved plans"
      testId="settings-skeleton-list"
    >
      <ApprovedPlanList plans={SAMPLE_APPROVED_PLANS} />
    </Skeleton>
  );
}

// ---------------------------------------------------------------------------
// Workflows.
// ---------------------------------------------------------------------------

/**
 * What a workflow row shows: its name, and its description already reduced
 * to plain text by the caller, so this module never loads a Markdown parser.
 */
export interface PipelineRowItem {
  readonly id: string;
  readonly name: string;
  readonly description: string | undefined;
}

/** Plain sample rows the loading skeleton measures. */
const SAMPLE_PIPELINES: readonly PipelineRowItem[] = [
  {
    id: 'sample-pipeline-1',
    name: 'Release notes',
    description: 'Drafts notes',
  },
  { id: 'sample-pipeline-2', name: 'Triage', description: 'Labels new issues' },
];

/** The shared pipelines as read-only info cards. */
export function PipelineList({
  pipelines,
}: {
  readonly pipelines: readonly PipelineRowItem[];
}): JSX.Element {
  return (
    <ul className="flex flex-col gap-2" data-testid="profile-pipelines-list">
      {pipelines.map((pipeline) => (
        <Surface
          as="li"
          variant="elevated"
          corner="16"
          padding="default"
          key={pipeline.id}
          data-testid="profile-pipeline-row"
        >
          <div className="flex items-start gap-3">
            <span className="mt-0.5 shrink-0 fg-accent">
              <Workflow size={18} aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-s font-medium fg-primary">
                {pipeline.name}
              </span>
              {pipeline.description && (
                <span className="mt-0.5 block truncate text-xs fg-secondary">
                  {pipeline.description}
                </span>
              )}
            </span>
          </div>
        </Surface>
      ))}
    </ul>
  );
}

export function PipelinesSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Loading workflows" testId="settings-skeleton-list">
      <PipelineList pipelines={SAMPLE_PIPELINES} />
    </Skeleton>
  );
}

// ---------------------------------------------------------------------------
// Digests.
// ---------------------------------------------------------------------------

export interface ProfileDigestsViewProps {
  readonly orgId: string;
  readonly userId: string;
  /** Display name of the subject, used in the other-viewer empty copy. */
  readonly memberName: string;
  /**
   * The viewer IS the subject. Changes the heading, the empty copy, and — most
   * importantly — where rows link: the owner goes to their own canonical
   * archive, everyone else to the member-scoped protected route.
   */
  readonly isOwnProfile: boolean;
}

/** Plain sample rows the loading skeleton measures. */
const SAMPLE_DIGESTS: readonly DigestArchiveItem[] = [
  {
    externalId: 'sample-digest-1',
    cadence: 'WEEKLY',
    periodStart: '2026-01-01T00:00:00.000Z',
    periodEnd: '2026-01-08T00:00:00.000Z',
    headline: 'Shipped the checkout fix',
    variant: 'FULL',
    status: 'READY',
    billedCredits: null,
    createdAt: '2026-01-08T00:00:00.000Z',
  },
  {
    externalId: 'sample-digest-2',
    cadence: 'WEEKLY',
    periodStart: '2026-01-08T00:00:00.000Z',
    periodEnd: '2026-01-15T00:00:00.000Z',
    headline: 'Cleaned up billing',
    variant: 'FULL',
    status: 'READY',
    billedCredits: null,
    createdAt: '2026-01-15T00:00:00.000Z',
  },
];

/** The loaded tab: the heading, the archive link, and the digest rows. */
export function ProfileDigestsView({
  digests,
  orgId,
  userId,
  memberName,
  isOwnProfile,
}: ProfileDigestsViewProps & {
  readonly digests: readonly DigestArchiveItem[];
}): JSX.Element {
  return (
    <div className="flex flex-col gap-3" data-testid="profile-digests-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Heading level={2} variant="title">
          {isOwnProfile ? 'Your work digests' : 'Shared digests'}
        </Heading>
        {isOwnProfile && (
          <SettingsLink
            href="/account/digests"
            className="text-s font-medium fg-accent hover:underline"
            data-testid="profile-digests-archive-link"
          >
            Open digest archive
          </SettingsLink>
        )}
      </div>
      <DigestList
        digests={digests}
        // The owner's rows go to the canonical personal permalink; another
        // member's go to the member-scoped route, which is the only one that
        // applies the share-safe projection.
        basePath={
          isOwnProfile
            ? '/account/digests'
            : `/organization/${orgId}/members/${userId}/digests`
        }
        emptyMessage={
          isOwnProfile
            ? 'No work digests yet. Generated and requested digests will appear here.'
            : // Reachable as a race: the tab was rendered because a feature
              // existed, and it was removed before this fetch resolved.
              `${memberName} hasn't shared any work digests with this organization.`
        }
      />
    </div>
  );
}

export function ProfileDigestsSkeleton(
  props: ProfileDigestsViewProps,
): JSX.Element {
  return (
    <Skeleton loading label="Loading digests" testId="settings-skeleton-list">
      <ProfileDigestsView digests={SAMPLE_DIGESTS} {...props} />
    </Skeleton>
  );
}
