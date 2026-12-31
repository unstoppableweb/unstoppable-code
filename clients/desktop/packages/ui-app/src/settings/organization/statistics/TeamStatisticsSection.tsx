'use client';

import { Tooltip } from '@canopy/ui-shared/components';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
  type JSX,
} from 'react';
import {
  DelayedLoadingPlaceholder,
  ErrorBanner,
  Fact,
  FactList,
  SegmentedControl,
  type SegmentedControlOption,
  Heading,
  DataTable,
  type DataTableColumn,
  type DataTableColumnGroup,
} from '@canopy/ui-shared/components';
import { getTelemetryToolCategoryLabel } from '@canopy/ui-shared/lib/telemetry-tool-category';
import { formatImpactScore } from '@canopy/ui-shared/lib';
import type {
  SubscriptionPlanUsageRow,
  TelemetryTimeGranularity,
  TelemetryUserLeaderboardRow,
  TeamUsageResponse,
} from '@canopy/protocol/telemetry';
import type {
  OrganizationMember,
  OrganizationSubTeam,
} from '@canopy/protocol/settings/organization';
import {
  SettingsLink,
  useSettingsClient,
  useSettingsPathname,
  useSettingsPrivacy,
  useSettingsRouter,
  useSettingsSearchParams,
} from '../../host';
import { fetchTeamUsage } from '../team-api';
import { useSettingsLoadFailure } from '../../errors';
import {
  STATISTICS_ERROR_SCOPE,
  USAGE_KNOWN_LOAD_ERRORS,
} from './usage-error-copy';
import { useViewerDataSharing } from '../use-viewer-data-sharing';
import { OrganizationDataSharingOptIn } from '../web-data-sharing-opt-in';
import type {
  CategoryBarChart as CategoryBarChartComponent,
  CategoryDatum,
  StackedTimeSeriesChart as StackedTimeSeriesChartComponent,
} from '../../../charts/charts';
import { categoryBarChartHeight } from '../../../charts/chart-layout';
import { memberProfileHref } from '../profile-links';
import { formatProviderLabel } from './run-display';
import { HeadlineCards } from './HeadlineCards';
import {
  ACTIVITY_COLUMNS,
  DEFAULT_GRANULARITY,
  DEFAULT_RANGE_KEY,
  DEFAULT_SCOPE,
  DEFAULT_TAB,
  DimToggle,
  MS_PER_DAY,
  PIPELINE_USAGE_COLUMNS,
  StatisticsPanel,
  StatisticsToolbar,
  parseGranularity,
  parseMetricTab,
  parseRangeKey,
  parseScope,
  rangeKeyForMs,
  rangeMsForKey,
  type MetricTab,
} from './statistics-parts';
import { StatisticsTabSkeleton } from './statistics-skeleton';
import {
  costBucketTotal,
  formatCount,
  formatDuration,
  formatImpact,
  formatPercent,
  formatRate,
  formatTokens,
  formatUsd,
  impactBucketTotal,
  pivotBuckets,
  tokenBucketTotal,
} from './format';
import type { SettingsFailure } from '../../errors';
import { Surface } from '@canopy/ui-shared/components';

const LazyStackedTimeSeriesChart = lazy(() =>
  import('../../../charts/charts').then((module) => ({
    default: module.StackedTimeSeriesChart,
  })),
);
const LazyCategoryBarChart = lazy(() =>
  import('../../../charts/charts').then((module) => ({
    default: module.CategoryBarChart,
  })),
);

function cx(...classNames: ReadonlyArray<string | undefined>): string {
  return classNames.filter(Boolean).join(' ');
}

function StackedTimeSeriesChart(
  props: ComponentProps<typeof StackedTimeSeriesChartComponent>,
): JSX.Element {
  const empty =
    props.series.rows.length === 0 || props.series.keys.length === 0;
  return (
    <Suspense
      fallback={
        <div
          aria-hidden="true"
          className={empty ? 'h-48 w-full' : 'h-72 w-full'}
          data-testid="chart-loading"
        />
      }
    >
      <LazyStackedTimeSeriesChart {...props} />
    </Suspense>
  );
}

function CategoryBarChart(
  props: ComponentProps<typeof CategoryBarChartComponent>,
): JSX.Element {
  return (
    <Suspense
      fallback={
        <div
          aria-hidden="true"
          className={props.data.length === 0 ? 'h-48 w-full' : 'w-full'}
          style={
            props.data.length === 0
              ? undefined
              : { height: categoryBarChartHeight(props.data.length) }
          }
          data-testid="chart-loading"
        />
      }
    >
      <LazyCategoryBarChart {...props} />
    </Suspense>
  );
}

interface TeamStatisticsSectionProps {
  orgId: string;
  organizationName: string;
  viewerIdentity?: string;
  mobileBrowser: boolean;
  subTeams: readonly OrganizationSubTeam[];
  members: readonly OrganizationMember[];
  personal?: boolean;
}

export function TeamStatisticsSection({
  orgId,
  organizationName,
  viewerIdentity,
  mobileBrowser,
  subTeams,
  members,
  personal = false,
}: TeamStatisticsSectionProps): JSX.Element {
  const client = useSettingsClient();
  const router = useSettingsRouter();
  const pathname = useSettingsPathname();
  const searchParams = useSettingsSearchParams();
  const { blockClassName } = useSettingsPrivacy();

  const parsedTab = parseMetricTab(searchParams.get('tab'));
  const activeTab =
    personal && parsedTab === 'people' ? DEFAULT_TAB : parsedTab;
  const scope = personal
    ? DEFAULT_SCOPE
    : parseScope(searchParams.get('scope'));
  const teamId = personal ? '' : (searchParams.get('team') ?? '');
  const granularity = parseGranularity(searchParams.get('gran'));
  const rangeKey = parseRangeKey(searchParams.get('range'));
  const rangeMs = rangeMsForKey(rangeKey);
  const userId = personal ? '' : (searchParams.get('user') ?? '');

  const updateParams = useCallback(
    (partial: Record<string, string | null>): void => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(partial)) {
        if (value === null || value === '') {
          next.delete(key);
        } else {
          next.set(key, value);
        }
      }
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [pathname, router, searchParams],
  );

  const [tokenDim, setTokenDim] = useState<'provider' | 'model'>('provider');
  const [costDim, setCostDim] = useState<'provider' | 'model'>('provider');
  const [peopleDetailed, setPeopleDetailed] = useState(false);

  const loadErrorCopy = useSettingsLoadFailure(STATISTICS_ERROR_SCOPE);
  const [usage, setUsage] = useState<TeamUsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const effectiveTeamId = scope === 'team' ? teamId : '';
  const awaitingTeamSelection = scope === 'team' && !effectiveTeamId;

  useEffect(() => {
    if (awaitingTeamSelection) {
      return;
    }

    let ignore = false;
    const endIso = new Date().toISOString();
    const startIso = new Date(Date.now() - rangeMs).toISOString();

    void (async (): Promise<void> => {
      setLoading(true);
      setError(null);
      try {
        const result = await fetchTeamUsage(client, orgId, {
          scope,
          teamId: effectiveTeamId || undefined,
          granularity,
          startIso,
          endIso,
          userId: userId || undefined,
        });
        if (!ignore) {
          setUsage(result);
        }
      } catch (err: unknown) {
        if (!ignore) {
          setError(loadErrorCopy(err, USAGE_KNOWN_LOAD_ERRORS));
          setUsage(null);
        }
      } finally {
        if (!ignore) {
          setLoading(false);
        }
      }
    })();

    return (): void => {
      ignore = true;
    };
  }, [
    client,
    orgId,
    scope,
    effectiveTeamId,
    granularity,
    rangeMs,
    userId,
    awaitingTeamSelection,
    loadErrorCopy,
    reloadToken,
  ]);

  const hasActiveFilters =
    scope !== DEFAULT_SCOPE ||
    granularity !== DEFAULT_GRANULARITY ||
    userId !== '';

  const viewerSharing = useViewerDataSharing(orgId, viewerIdentity);
  const viewerUserId =
    viewerSharing.state === 'ready'
      ? viewerSharing.status.viewerUserId.toLowerCase()
      : null;
  const viewerMissingFromLeaderboard =
    viewerUserId !== null &&
    !loading &&
    usage !== null &&
    scope === 'organization' &&
    usage.scope === 'organization' &&
    userId === '' &&
    usage.filterUserId === null &&
    !usage.byUser.some((row) => row.userId?.toLowerCase() === viewerUserId);
  const peopleSharingHint = viewerMissingFromLeaderboard ? (
    <OrganizationDataSharingOptIn
      feature="leaderboards"
      orgId={orgId}
      organizationName={organizationName}
      mobileBrowser={mobileBrowser}
      sharing={viewerSharing}
    />
  ) : null;

  const handleRangeChange = (ms: number): void => {
    const nextGranularity: TelemetryTimeGranularity =
      ms <= MS_PER_DAY ? 'hour' : granularity === 'hour' ? 'day' : granularity;
    updateParams({
      range: ms === rangeMsForKey(DEFAULT_RANGE_KEY) ? null : rangeKeyForMs(ms),
      gran: nextGranularity === DEFAULT_GRANULARITY ? null : nextGranularity,
    });
  };

  return (
    <section
      className="flex flex-col gap-5"
      data-testid="team-statistics-section"
    >
      <StatisticsToolbar
        personal={personal}
        activeTab={activeTab}
        onTabChange={(tab): void =>
          updateParams({ tab: tab === DEFAULT_TAB ? null : tab })
        }
        rangeMs={rangeMs}
        onRangeChange={handleRangeChange}
        filters={{
          scope,
          onScopeChange: (next) =>
            updateParams({
              scope: next === 'organization' ? null : 'team',
              team: next === 'organization' ? null : teamId,
            }),
          teamId,
          onTeamChange: (next) => updateParams({ team: next }),
          subTeams,
          granularity,
          onGranularityChange: (next) =>
            updateParams({ gran: next === DEFAULT_GRANULARITY ? null : next }),
          userId,
          onUserChange: (next) => updateParams({ user: next }),
          members,
          hasActiveFilters,
          blockClassName,
        }}
      />

      <ErrorBanner
        errorSource="team-statistics-section"
        error={error?.copy}
        details={error?.details}
        onRetry={() => setReloadToken((token) => token + 1)}
      />

      {awaitingTeamSelection ? (
        <Surface variant="dashed">
          <p
            className="px-4 py-12 text-center text-s fg-secondary"
            data-testid="usage-select-team"
          >
            Select a team to view its usage.
          </p>
        </Surface>
      ) : loading && !usage ? (
        <div data-testid="usage-loading">
          <DelayedLoadingPlaceholder>
            <StatisticsTabSkeleton tab={activeTab} />
          </DelayedLoadingPlaceholder>
        </div>
      ) : error ? null : !usage ? (
        <Surface variant="dashed">
          <p
            className="px-4 py-12 text-center text-s fg-secondary"
            data-testid="usage-empty"
          >
            No usage data available for this selection.
          </p>
        </Surface>
      ) : (
        <TabContent
          tab={activeTab}
          orgId={orgId}
          blockClassName={blockClassName}
          usage={usage}
          tokenDim={tokenDim}
          onTokenDimChange={setTokenDim}
          costDim={costDim}
          onCostDimChange={setCostDim}
          peopleDetailed={peopleDetailed}
          onPeopleDetailedChange={setPeopleDetailed}
          peopleSharingHint={peopleSharingHint}
        />
      )}
    </section>
  );
}

interface TabContentProps {
  tab: MetricTab;
  orgId: string;
  blockClassName: string;
  usage: TeamUsageResponse;
  tokenDim: 'provider' | 'model';
  onTokenDimChange: (dim: 'provider' | 'model') => void;
  costDim: 'provider' | 'model';
  onCostDimChange: (dim: 'provider' | 'model') => void;
  peopleDetailed: boolean;
  onPeopleDetailedChange: (detailed: boolean) => void;
  peopleSharingHint?: JSX.Element | null;
}

function TabContent({
  tab,
  orgId,
  blockClassName,
  usage,
  tokenDim,
  onTokenDimChange,
  costDim,
  onCostDimChange,
  peopleDetailed,
  onPeopleDetailedChange,
  peopleSharingHint = null,
}: TabContentProps): JSX.Element {
  const granularity = usage.range.granularity;
  const bucketGrid = useMemo(
    () => ({
      startIso: usage.range.startIso,
      endIso: usage.range.endIso,
      granularity,
    }),
    [granularity, usage.range.endIso, usage.range.startIso],
  );
  const tokenBuckets =
    tokenDim === 'provider' ? usage.tokensByProvider : usage.tokensByModel;
  const tokenSeries = useMemo(
    () => pivotBuckets(tokenBuckets, tokenBucketTotal, bucketGrid),
    [bucketGrid, tokenBuckets],
  );
  const tokenBreakdown = useMemo(
    () => aggregateTokenBreakdown(tokenBuckets),
    [tokenBuckets],
  );
  const costBuckets =
    costDim === 'provider' ? usage.costByProvider : usage.costByModel;
  const costSeries = useMemo(
    () => pivotBuckets(costBuckets, costBucketTotal, bucketGrid),
    [bucketGrid, costBuckets],
  );
  const costBreakdown = useMemo(
    () => aggregateCostBreakdown(costBuckets),
    [costBuckets],
  );
  const billedByProvider = useMemo(() => {
    const map = new Map<string, number>();
    for (const bucket of usage.billedCost?.byBucket ?? []) {
      const key = bucket.key.toLowerCase();
      map.set(key, (map.get(key) ?? 0) + bucket.totalCostUsd);
    }
    return map;
  }, [usage.billedCost]);
  const peopleTableColumns = useMemo(
    () => peopleColumns(orgId, peopleDetailed, blockClassName),
    [orgId, peopleDetailed, blockClassName],
  );
  const impactSeries = useMemo(
    () => pivotBuckets(usage.impactByUser, impactBucketTotal, bucketGrid),
    [bucketGrid, usage.impactByUser],
  );
  const pipelinePeopleColumns = useMemo(
    () => peoplePipelineColumns(orgId, blockClassName),
    [orgId, blockClassName],
  );
  const pipelinePeopleRows = useMemo(
    () =>
      usage.byUser
        .filter((row) => row.pipelineRuns > 0)
        .sort((a, b) => b.pipelineAgentSteps - a.pipelineAgentSteps),
    [usage.byUser],
  );

  switch (tab) {
    case 'overview':
      return (
        <div className="flex flex-col gap-6">
          <section className="flex flex-col gap-4">
            <Heading level={2} variant="section">
              Key metrics
            </Heading>
            <HeadlineCards cards={usage.headline} />
          </section>
          <section className="flex flex-col gap-4">
            <Heading level={2} variant="section">
              Usage details
            </Heading>
            <StatisticsPanel
              title="Usage over time"
              action={
                <DimToggle
                  value={costDim}
                  onChange={onCostDimChange}
                  testId="cost-dim-toggle"
                />
              }
            >
              <StackedTimeSeriesChart
                series={costSeries}
                granularity={granularity}
                valueFormatter={formatUsd}
                ariaLabel="Observed usage over time"
              />
            </StatisticsPanel>
            <StatisticsPanel title={`Usage by ${costDim}`}>
              <DataTable
                testId="cost-breakdown-table"
                rows={costBreakdown}
                rowKey={(row) => row.key}
                emptyLabel="No observed usage recorded for this range."
                columns={costBreakdownColumns(
                  costDim,
                  costDim === 'provider' && usage.billedCost
                    ? billedByProvider
                    : undefined,
                )}
              />
            </StatisticsPanel>
            {usage.billedCost ? (
              <StatisticsPanel
                title="Subscriptions"
                subtitle="Estimated subscription billing grouped by provider and plan type."
              >
                <>
                  <DataTable
                    testId="subscriptions-table"
                    rows={usage.billedCost.plans}
                    rowKey={(row) => `${row.provider}:${row.planKey}`}
                    emptyLabel="No subscription plans attributed for this range."
                    columns={subscriptionPlanColumns()}
                  />
                  {usage.billedCost.unpricedAccountCount > 0 ? (
                    <p
                      className="pt-2 text-xs fg-secondary"
                      data-testid="subscriptions-unpriced-note"
                    >
                      {usage.billedCost.unpricedAccountCount} subscription
                      account
                      {usage.billedCost.unpricedAccountCount === 1
                        ? ''
                        : 's'}{' '}
                      on unpriced plans. Set prices in Settings.
                    </p>
                  ) : null}
                </>
              </StatisticsPanel>
            ) : null}
            {usage.autoRoutingSavings ? (
              <StatisticsPanel
                title="Model routing"
                subtitle="Saved by picking a model for each message, apart from subscription savings."
                testId="auto-routing-panel"
              >
                <AutoRoutingSavingsPanel savings={usage.autoRoutingSavings} />
              </StatisticsPanel>
            ) : null}
          </section>
        </div>
      );

    case 'tokens': {
      return (
        <div className="flex flex-col gap-6">
          <StatisticsPanel
            title="Tokens over time"
            action={
              <DimToggle
                value={tokenDim}
                onChange={onTokenDimChange}
                testId="token-dim-toggle"
              />
            }
          >
            <StackedTimeSeriesChart
              series={tokenSeries}
              granularity={granularity}
              valueFormatter={formatTokens}
              ariaLabel="Tokens over time"
            />
          </StatisticsPanel>
          <StatisticsPanel title={`Tokens by ${tokenDim}`}>
            <DataTable
              testId="tokens-breakdown-table"
              rows={tokenBreakdown}
              rowKey={(row) => row.key}
              emptyLabel="No token usage for this range."
              columns={tokenBreakdownColumns(tokenDim)}
            />
          </StatisticsPanel>
        </div>
      );
    }

    case 'people':
      return (
        <div className="flex flex-col gap-6">
          <StatisticsPanel
            title="Team impact over time"
            subtitle="Merged PRs at merge time; Cowork work items at last activity"
          >
            <StackedTimeSeriesChart
              series={impactSeries}
              granularity={granularity}
              valueFormatter={formatImpact}
              ariaLabel="Team impact over time"
              className={blockClassName || undefined}
            />
          </StatisticsPanel>
          {peopleSharingHint}
          <StatisticsPanel
            title="Impact leaderboard"
            action={
              <ColumnsToggle
                detailed={peopleDetailed}
                onChange={onPeopleDetailedChange}
              />
            }
          >
            <DataTable
              testId="people-table"
              rows={usage.byUser}
              rowKey={(row) => row.userId ?? 'unknown'}
              emptyLabel="No attributed usage for this range."
              defaultSort={{ key: 'impact', direction: 'desc' }}
              columnGroups={
                peopleDetailed
                  ? PEOPLE_COLUMN_GROUPS_DETAILED
                  : PEOPLE_COLUMN_GROUPS_COMPACT
              }
              columns={peopleTableColumns}
            />
          </StatisticsPanel>
          {peopleDetailed ? (
            <StatisticsPanel title="Workflows">
              <DataTable
                testId="people-pipelines-table"
                rows={pipelinePeopleRows}
                rowKey={(row) => row.userId ?? 'unknown'}
                emptyLabel="No completed workflow runs for this range."
                defaultSort={{ key: 'agentSteps', direction: 'desc' }}
                columns={pipelinePeopleColumns}
              />
            </StatisticsPanel>
          ) : null}
        </div>
      );

    case 'pipelines':
      return (
        <StatisticsPanel title="Workflow usage">
          <DataTable
            testId="pipelines-table"
            rows={usage.pipelines}
            rowKey={(row) => row.clientPipelineId}
            emptyLabel="No workflow runs for this range."
            columns={PIPELINE_USAGE_COLUMNS}
          />
        </StatisticsPanel>
      );

    case 'tools': {
      const data: CategoryDatum[] = usage.toolCategoryTotals.map((total) => ({
        label: getTelemetryToolCategoryLabel(total.toolCategory),
        value: total.total,
      }));
      return (
        <StatisticsPanel title="Tool usage by category">
          <CategoryBarChart
            data={data}
            valueFormatter={formatCount}
            ariaLabel="Tool usage by category"
          />
        </StatisticsPanel>
      );
    }

    case 'activity':
      return (
        <StatisticsPanel title="Turns by event type & status">
          <DataTable
            testId="activity-table"
            rows={usage.eventTypeStatusCounts}
            rowKey={(row, index) => `${row.eventType}-${row.status}-${index}`}
            emptyLabel="No agent activity for this range."
            columns={ACTIVITY_COLUMNS}
          />
        </StatisticsPanel>
      );

    default:
      return <></>;
  }
}

interface TokenBreakdownRow {
  key: string;
  inputTokens: number;
  outputTokens: number;
  total: number;
}

function aggregateTokenBreakdown(
  buckets: TeamUsageResponse['tokensByProvider'],
): TokenBreakdownRow[] {
  const byKey = new Map<string, TokenBreakdownRow>();
  for (const bucket of buckets) {
    const row = byKey.get(bucket.key) ?? {
      key: bucket.key,
      inputTokens: 0,
      outputTokens: 0,
      total: 0,
    };
    row.inputTokens += bucket.inputTokens;
    row.outputTokens += bucket.outputTokens;
    row.total += tokenBucketTotal(bucket);
    byKey.set(bucket.key, row);
  }
  return Array.from(byKey.values()).sort((a, b) => b.total - a.total);
}

function tokenBreakdownColumns(
  dim: 'provider' | 'model',
): Array<DataTableColumn<TokenBreakdownRow>> {
  return [
    { key: 'key', header: dim, render: (row) => row.key },
    {
      key: 'input',
      header: 'Input',
      align: 'right',
      render: (row) => formatTokens(row.inputTokens),
    },
    {
      key: 'output',
      header: 'Output',
      align: 'right',
      render: (row) => formatTokens(row.outputTokens),
    },
    {
      key: 'total',
      header: 'Total',
      align: 'right',
      render: (row) => formatTokens(row.total),
    },
  ];
}

interface CostBreakdownRow {
  key: string;
  total: number;
}

function aggregateCostBreakdown(
  buckets: TeamUsageResponse['costByProvider'],
): CostBreakdownRow[] {
  const byKey = new Map<string, CostBreakdownRow>();
  for (const bucket of buckets) {
    const row = byKey.get(bucket.key) ?? { key: bucket.key, total: 0 };
    row.total += costBucketTotal(bucket);
    byKey.set(bucket.key, row);
  }
  return Array.from(byKey.values()).sort((a, b) => b.total - a.total);
}

function costBreakdownColumns(
  dim: 'provider' | 'model',
  billedByKey?: ReadonlyMap<string, number>,
): Array<DataTableColumn<CostBreakdownRow>> {
  const columns: Array<DataTableColumn<CostBreakdownRow>> = [
    { key: 'key', header: dim, render: (row) => row.key },
    {
      key: 'total',
      header: 'Observed usage',
      align: 'right',
      render: (row) => formatUsd(row.total),
    },
  ];
  if (billedByKey) {
    columns.push(
      {
        key: 'billed',
        header: 'Subscription cost (est.)',
        align: 'right',
        render: (row) => formatUsd(billedByKey.get(row.key.toLowerCase()) ?? 0),
      },
      {
        key: 'savings',
        header: 'Savings (est.)',
        align: 'right',
        render: (row) =>
          formatUsd(row.total - (billedByKey.get(row.key.toLowerCase()) ?? 0)),
      },
    );
  }
  return columns;
}

function subscriptionPlanColumns(): Array<
  DataTableColumn<SubscriptionPlanUsageRow>
> {
  return [
    { key: 'plan', header: 'Plan', render: (row) => row.label },
    {
      key: 'provider',
      header: 'Provider',
      render: (row) => formatProviderLabel(row.provider),
    },
    {
      key: 'accounts',
      header: 'Accounts',
      align: 'right',
      render: (row) => formatCount(row.accountCount),
    },
    {
      key: 'monthly',
      header: 'Monthly price',
      align: 'right',
      render: (row) =>
        row.effectiveMonthlyUsd === null
          ? '—'
          : formatUsd(row.effectiveMonthlyUsd),
    },
    {
      key: 'billed',
      header: 'Billed in range',
      align: 'right',
      render: (row) => formatUsd(row.billedUsd),
    },
  ];
}

const IMPACT_TOOLTIP =
  'Merged-PR base score (commit type + size) plus ticket linkage and cross-repo ' +
  'work, a delivery score for Cowork work items, a bonus per implemented plan, ' +
  'and a soft-capped bonus for agent turns weighted by the tools they used.';

const PEOPLE_COLUMN_GROUPS_DETAILED: ReadonlyArray<DataTableColumnGroup> = [
  { label: 'Person', span: 1 },
  { label: 'Impact', span: 1 },
  { label: 'Activity', span: 13 },
  { label: 'Quality', span: 2 },
  { label: 'Tickets', span: 1 },
  { label: 'Usage', span: 4 },
];

const PEOPLE_COLUMN_GROUPS_COMPACT: ReadonlyArray<DataTableColumnGroup> = [
  { label: 'Person', span: 1 },
  { label: 'Impact', span: 1 },
  { label: 'Activity', span: 4 },
  { label: 'Tickets', span: 1 },
  { label: 'Usage', span: 1 },
];

const COMPACT_PEOPLE_COLUMN_KEYS: ReadonlySet<string> = new Set([
  'user',
  'impact',
  'prsMerged',
  'plansImplemented',
  'agentTurns',
  'deliveryEntries',
  'ticketLinked',
  'costPerMergedPr',
]);

function rateForSort(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function MemberName({
  orgId,
  row,
  blockClassName,
}: {
  orgId: string;
  row: TelemetryUserLeaderboardRow;
  blockClassName: string;
}): JSX.Element | string {
  const name = row.userName ?? 'Unknown';
  if (row.userId) {
    return (
      <SettingsLink
        href={memberProfileHref(orgId, row.userId)}
        data-testid="member-profile-link"
        className={cx('font-medium fg-accent hover:underline', blockClassName)}
      >
        {name}
      </SettingsLink>
    );
  }
  return blockClassName ? <span className={blockClassName}>{name}</span> : name;
}

function peopleColumns(
  orgId: string,
  detailed: boolean,
  blockClassName: string,
): Array<DataTableColumn<TelemetryUserLeaderboardRow>> {
  const columns: Array<DataTableColumn<TelemetryUserLeaderboardRow>> = [
    {
      key: 'user',
      header: 'Person',
      tooltip:
        'Team member the activity is attributed to. Links to their profile.',
      sortValue: (row) => row.userName ?? 'Unknown',
      render: (row) => (
        <MemberName orgId={orgId} row={row} blockClassName={blockClassName} />
      ),
    },
    {
      key: 'impact',
      header: 'Score',
      align: 'right',
      tooltip: IMPACT_TOOLTIP,
      sortValue: (row) => row.impactScore,
      render: (row) => (
        <Tooltip
          replayBlock
          label={IMPACT_TOOLTIP}
          clamp
          disabled={!IMPACT_TOOLTIP}
          className="min-w-0 max-w-full"
          allowShrink
        >
          <span tabIndex={0} className="font-medium fg-primary">
            {formatImpactScore(row.impactScore)}
          </span>
        </Tooltip>
      ),
    },
    {
      key: 'prsOpened',
      header: 'PRs opened',
      align: 'right',
      tooltip: 'Pull requests this person opened during the selected range.',
      sortValue: (row) => row.prsCreated,
      render: (row) => formatCount(row.prsCreated),
    },
    {
      key: 'prsMerged',
      header: 'PRs merged',
      align: 'right',
      tooltip:
        'Pull requests this person had merged during the range. Drives the base Impact score.',
      sortValue: (row) => row.prsMerged,
      render: (row) => formatCount(row.prsMerged),
    },
    {
      key: 'mergeRate',
      header: 'Merge rate',
      align: 'right',
      tooltip:
        'PRs merged divided by PRs opened, in range. Shown as a percent; blank when no PRs were opened.',
      sortValue: (row) => rateForSort(row.prsMerged, row.prsCreated),
      render: (row) => formatPercent(row.prsMerged, row.prsCreated),
    },
    {
      key: 'plans',
      header: 'Plans created',
      align: 'right',
      tooltip: 'Plans this person created during the range.',
      sortValue: (row) => row.plansCreated,
      render: (row) => formatCount(row.plansCreated),
    },
    {
      key: 'plansImplemented',
      header: 'Plans',
      align: 'right',
      tooltip:
        'Plans this person started implementing in range. Each adds +1 to Impact, capped at PRs merged.',
      sortValue: (row) => row.plansImplemented,
      render: (row) => formatCount(row.plansImplemented),
    },
    {
      key: 'worktrees',
      header: 'Worktrees',
      align: 'right',
      tooltip: 'Worktrees this person created during the range.',
      sortValue: (row) => row.worktreesCreated,
      render: (row) => formatCount(row.worktreesCreated),
    },
    {
      key: 'linesChanged',
      header: 'Lines',
      align: 'right',
      tooltip:
        'Total lines changed (additions + deletions) across the PRs this person opened in range.',
      sortValue: (row) => row.linesChanged,
      render: (row) => formatCount(row.linesChanged),
    },
    {
      key: 'cycleTime',
      header: 'Avg cycle',
      align: 'right',
      tooltip:
        'Mean time from PR opened to merged, over merged PRs that have both timestamps.',
      sortValue: (row) => row.avgCycleTimeMs,
      render: (row) =>
        row.avgCycleTimeMs > 0 ? formatDuration(row.avgCycleTimeMs) : '—',
    },
    {
      key: 'agentTurns',
      header: 'Agent turns',
      align: 'right',
      tooltip:
        'Agent turns that actually ran for this person in range — chat, plan ' +
        'chat, Cowork chat and workflow agent steps. Excludes helper and ' +
        'advisory turns, and turns still running. Feeds a soft-capped bonus ' +
        'into Impact, weighted by the tools each turn used. Metric definition ' +
        'changed on 2026-08-21; earlier rows counted declared workflow steps.',
      sortValue: (row) => row.agentTurns,
      render: (row) => formatCount(row.agentTurns),
    },
    {
      key: 'turnsPerUnit',
      header: 'Turns / unit',
      align: 'right',
      tooltip:
        'Agent turns divided by delivered units (PRs merged + scoring Cowork ' +
        'work items). A cost-shape signal, not a quality score — hard problems ' +
        'legitimately cost more turns. Blank when nothing was delivered.',
      sortValue: (row) =>
        rateForSort(row.agentTurns, row.prsMerged + row.deliveryEntries),
      render: (row): string => {
        const units = row.prsMerged + row.deliveryEntries;
        return units > 0 ? formatRate(row.agentTurns / units) : '—';
      },
    },
    {
      key: 'deliveryEntries',
      header: 'Work items',
      align: 'right',
      tooltip:
        'Cowork work items with enough in-range substance to score. Each one adds ' +
        'its own delivery points to Impact.',
      sortValue: (row) => row.deliveryEntries,
      render: (row) => formatCount(row.deliveryEntries),
    },
    {
      key: 'deliveryArtifacts',
      header: 'Artifacts',
      align: 'right',
      tooltip:
        'Files written or edited across scoring Cowork work items. Sizes each ' +
        "item's delivery contribution to Impact.",
      sortValue: (row) => row.deliveryArtifacts,
      render: (row) => formatCount(row.deliveryArtifacts),
    },
    {
      key: 'deliverySharedRuns',
      header: 'Shared',
      align: 'right',
      tooltip:
        'Cowork runs shared with the team in range. Adds a bonus to Impact, ' +
        'capped at the number of scoring work items.',
      sortValue: (row) => row.deliverySharedRuns,
      render: (row) => formatCount(row.deliverySharedRuns),
    },
    {
      key: 'checkPassRate',
      header: 'Check pass',
      align: 'right',
      tooltip:
        'PRs with passing checks divided by PRs with a decided check status (passing or failing).',
      sortValue: (row) => rateForSort(row.checksPassing, row.checksDecided),
      render: (row) => formatPercent(row.checksPassing, row.checksDecided),
    },
    {
      key: 'avgPrSize',
      header: 'Avg PR size',
      align: 'right',
      tooltip:
        'Mean lines changed (additions + deletions) per PR this person opened in range.',
      sortValue: (row) => row.avgPrSize,
      render: (row) => (row.avgPrSize > 0 ? formatCount(row.avgPrSize) : '—'),
    },
    {
      key: 'ticketLinked',
      header: 'Linked',
      align: 'right',
      tooltip:
        'Share of PRs whose title references a Linear-style ticket (e.g. ABC-123). Earns Impact linkage and cross-repo bonuses.',
      sortValue: (row) => rateForSort(row.prsWithTicket, row.prsCreated),
      render: (row) => formatPercent(row.prsWithTicket, row.prsCreated),
    },
    {
      key: 'billedTurns',
      header: 'Billed turns',
      align: 'right',
      tooltip:
        'Every agent turn attributed to this person in range, including helper ' +
        'and advisory turns. This is the denominator the cost and token ' +
        'columns are measured over, so it runs higher than Agent turns.',
      sortValue: (row) => row.turnCount,
      render: (row) => formatCount(row.turnCount),
    },
    {
      key: 'cost',
      header: 'Observed usage',
      align: 'right',
      tooltip:
        'Total observed agent usage (USD) attributed to this person in range.',
      sortValue: (row) => row.totalCostUsd,
      render: (row) => formatUsd(row.totalCostUsd),
    },
    {
      key: 'costPerMergedPr',
      header: '$ / PR',
      align: 'right',
      tooltip: 'Total observed agent usage divided by PRs merged in range.',
      sortValue: (row) => rateForSort(row.totalCostUsd, row.prsMerged),
      render: (row) =>
        row.prsMerged > 0 ? formatUsd(row.totalCostUsd / row.prsMerged) : '—',
    },
    {
      key: 'tokens',
      header: 'Tokens',
      align: 'right',
      tooltip:
        'Total input + output tokens attributed to this person in range.',
      sortValue: (row) => row.inputTokens + row.outputTokens,
      render: (row) => formatTokens(row.inputTokens + row.outputTokens),
    },
  ];

  return detailed
    ? columns
    : columns.filter((column) => COMPACT_PEOPLE_COLUMN_KEYS.has(column.key));
}

function peoplePipelineColumns(
  orgId: string,
  blockClassName: string,
): Array<DataTableColumn<TelemetryUserLeaderboardRow>> {
  return [
    {
      key: 'user',
      header: 'Person',
      tooltip:
        'Team member the workflow runs are attributed to. Links to their profile.',
      sortValue: (row) => row.userName ?? 'Unknown',
      render: (row) => (
        <MemberName orgId={orgId} row={row} blockClassName={blockClassName} />
      ),
    },
    {
      key: 'runs',
      header: 'Runs',
      align: 'right',
      tooltip: 'Completed workflow runs attributed to this person in range.',
      sortValue: (row) => row.pipelineRuns,
      render: (row) => formatCount(row.pipelineRuns),
    },
    {
      key: 'successRate',
      header: 'Success rate',
      align: 'right',
      tooltip:
        'Succeeded runs divided by decided runs (succeeded + failed). Blank when no runs were decided.',
      sortValue: (row) =>
        rateForSort(
          row.pipelineRunsSucceeded,
          row.pipelineRunsSucceeded + row.pipelineRunsFailed,
        ),
      render: (row) =>
        formatPercent(
          row.pipelineRunsSucceeded,
          row.pipelineRunsSucceeded + row.pipelineRunsFailed,
        ),
    },
    {
      key: 'agentSteps',
      header: 'Agent steps',
      align: 'right',
      tooltip:
        'Agent steps that actually ran across completed workflow runs in ' +
        'range, counted separately per matrix variant, retry attempt, ' +
        'iteration and parallel agent. No longer feeds Impact; Agent turns ' +
        'does. Metric definition changed on 2026-08-21; earlier rows count ' +
        'every declared step, including steps that never ran.',
      sortValue: (row) => row.pipelineAgentSteps,
      render: (row) => formatCount(row.pipelineAgentSteps),
    },
    {
      key: 'distinctPipelines',
      header: 'Distinct workflows',
      align: 'right',
      tooltip: 'Distinct workflows this person ran to completion in range.',
      sortValue: (row) => row.pipelineDistinctPipelines,
      render: (row) => formatCount(row.pipelineDistinctPipelines),
    },
    {
      key: 'retries',
      header: 'Retries',
      align: 'right',
      tooltip: 'Total step retries across this person’s completed runs.',
      sortValue: (row) => row.pipelineRetries,
      render: (row) => formatCount(row.pipelineRetries),
    },
    {
      key: 'avgRun',
      header: 'Avg run',
      align: 'right',
      tooltip: 'Mean run duration over this person’s completed runs in range.',
      sortValue: (row) => row.pipelineAvgRunMs,
      render: (row) =>
        row.pipelineAvgRunMs > 0 ? formatDuration(row.pipelineAvgRunMs) : '—',
    },
  ];
}

interface ColumnsToggleProps {
  detailed: boolean;
  onChange: (detailed: boolean) => void;
}

function ColumnsToggle({
  detailed,
  onChange,
}: ColumnsToggleProps): JSX.Element {
  return (
    <SegmentedControl
      label="People columns"
      semantics="toggle"
      width="content"
      dataTestId="people-columns-toggle"
      value={detailed ? 'detailed' : 'summary'}
      onChange={(next) => onChange(next === 'detailed')}
      options={COLUMNS_OPTIONS}
    />
  );
}

const COLUMNS_OPTIONS: readonly SegmentedControlOption<
  'summary' | 'detailed'
>[] = [
  { value: 'summary', label: 'Summary', dataTestId: 'people-columns-summary' },
  {
    value: 'detailed',
    label: 'Detailed',
    dataTestId: 'people-columns-detailed',
  },
];

function AutoRoutingSavingsPanel({
  savings,
}: {
  readonly savings: NonNullable<TeamUsageResponse['autoRoutingSavings']>;
}): JSX.Element {
  const rows: readonly {
    readonly key: string;
    readonly label: string;
    readonly value: string;
  }[] = [
    {
      key: 'benchmark',
      label: 'Your usual model (est.)',
      value:
        savings.benchmarkEstimatedExecutionCostUsd === null
          ? '—'
          : formatUsd(savings.benchmarkEstimatedExecutionCostUsd),
    },
    {
      key: 'selected',
      label: 'With model routing (est.)',
      value:
        savings.actualWithAutoCostUsd === null
          ? '—'
          : formatUsd(savings.actualWithAutoCostUsd),
    },
    {
      key: 'routing',
      label: 'Cost of picking',
      value:
        savings.routingCostUsd === null
          ? '—'
          : formatUsd(savings.routingCostUsd),
    },
    {
      key: 'net',
      label: 'Model routing savings (est.)',
      value:
        savings.netEstimatedSavingsUsd === null
          ? '—'
          : formatUsd(savings.netEstimatedSavingsUsd),
    },
  ];
  return (
    <div className="flex flex-col gap-3" data-testid="auto-routing-savings">
      <FactList
        layout="stacked"
        columns={4}
        valueSize="large"
        labelTone="secondary"
        columnGap="3"
        rowGap="3"
      >
        {rows.map((row) => (
          <Fact
            key={row.key}
            label={row.label}
            testId={`auto-routing-savings-${row.key}`}
          >
            {row.value}
          </Fact>
        ))}
      </FactList>
      <p
        className="text-xs fg-secondary"
        data-testid="auto-routing-savings-basis"
      >
        Based on {formatCount(savings.comparableTurnCount)} of{' '}
        {formatCount(savings.autoTurnCount)} routed turn
        {savings.autoTurnCount === 1 ? '' : 's'}.
      </p>
    </div>
  );
}
