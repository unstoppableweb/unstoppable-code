'use client';

import type { JSX } from 'react';
import type { SettingsRoute } from '@canopy/protocol/settings';
import { DataTable, Heading, Skeleton } from '@canopy/ui-shared/components';
import { categoryBarChartHeight } from '../../../charts/chart-layout';
import { useSettingsSearchParams } from '../../host';
import { useOrganizationHeaderModel } from '../organization-header-model';
import { HeadlineCardsSkeleton } from './HeadlineCards';
import {
  ACTIVITY_COLUMNS,
  DEFAULT_GRANULARITY,
  DEFAULT_TAB,
  DEFAULT_SCOPE,
  DimToggle,
  PIPELINE_USAGE_COLUMNS,
  StatisticsPanel,
  StatisticsToolbar,
  parseMetricTab,
  parseRangeKey,
  rangeMsForKey,
  type MetricTab,
  type StatisticsToolbarProps,
} from './statistics-parts';

const noop = (): void => undefined;

/** A time-series chart's height once drawn: its `h-72`. */
const TIME_SERIES_HEIGHT_PX = 288;

/** Tool categories a sample bar chart reserves room for. */
const SAMPLE_TOOL_CATEGORIES = 6;

/**
 * A chart's reserved height while its data loads. A chart is drawn on a
 * canvas, so there is nothing to measure: the space stays empty.
 */
function ChartReserve({ height }: { readonly height: number }): JSX.Element {
  return (
    <Skeleton loading label="Loading statistics" className="w-full">
      <div className="w-full" style={{ height }} />
    </Skeleton>
  );
}

/**
 * The Group by toggle as it first shows. Inert, so the sample never acts;
 * only the control, so the charts' status regions still announce.
 */
function SampleDimToggle(): JSX.Element {
  return (
    <div className="contents" inert>
      <DimToggle value="provider" onChange={noop} />
    </div>
  );
}

function TabSkeletonBody({ tab }: { readonly tab: MetricTab }): JSX.Element {
  switch (tab) {
    case 'overview':
      return (
        <div className="flex flex-col gap-6">
          <section className="flex flex-col gap-4">
            <Heading level={2} variant="section">
              Key metrics
            </Heading>
            <HeadlineCardsSkeleton />
          </section>
          <section className="flex flex-col gap-4">
            <Heading level={2} variant="section">
              Usage details
            </Heading>
            <StatisticsPanel
              title="Usage over time"
              action={<SampleDimToggle />}
            >
              <ChartReserve height={TIME_SERIES_HEIGHT_PX} />
            </StatisticsPanel>
          </section>
        </div>
      );
    case 'tokens':
      return (
        <div className="flex flex-col gap-6">
          <StatisticsPanel
            title="Tokens over time"
            action={<SampleDimToggle />}
          >
            <ChartReserve height={TIME_SERIES_HEIGHT_PX} />
          </StatisticsPanel>
        </div>
      );
    case 'people':
      return (
        <div className="flex flex-col gap-6">
          <StatisticsPanel
            title="Team impact over time"
            subtitle="Merged PRs at merge time; Cowork work items at last activity"
          >
            <ChartReserve height={TIME_SERIES_HEIGHT_PX} />
          </StatisticsPanel>
        </div>
      );
    case 'pipelines':
      return (
        <StatisticsPanel title="Workflow usage">
          <DataTable
            rows={[]}
            rowKey={(row) => row.clientPipelineId}
            loading
            columns={PIPELINE_USAGE_COLUMNS}
          />
        </StatisticsPanel>
      );
    case 'tools':
      return (
        <StatisticsPanel title="Tool usage by category">
          <ChartReserve
            height={categoryBarChartHeight(SAMPLE_TOOL_CATEGORIES)}
          />
        </StatisticsPanel>
      );
    case 'activity':
      return (
        <StatisticsPanel title="Turns by event type & status">
          <DataTable
            rows={[]}
            rowKey={(row) => `${row.eventType}-${row.status}`}
            loading
            columns={ACTIVITY_COLUMNS}
          />
        </StatisticsPanel>
      );
  }
}

/**
 * A Statistics tab while its usage loads: the tab's own headings and panels
 * as themselves, its figures and tables measured from sample data, and each
 * chart's height reserved.
 */
export function StatisticsTabSkeleton({
  tab,
}: {
  readonly tab: MetricTab;
}): JSX.Element {
  return (
    <div className="contents" data-testid="usage-tab-skeleton">
      <TabSkeletonBody tab={tab} />
    </div>
  );
}

const SAMPLE_FILTERS: StatisticsToolbarProps['filters'] = {
  scope: DEFAULT_SCOPE,
  onScopeChange: noop,
  teamId: '',
  onTeamChange: noop,
  subTeams: [],
  granularity: DEFAULT_GRANULARITY,
  onGranularityChange: noop,
  userId: '',
  onUserChange: noop,
  members: [],
  hasActiveFilters: false,
  blockClassName: '',
};

/**
 * The tab and range come from the URL, as the section reads them. Whether
 * the organization is personal comes from the cached detail or bootstrap
 * membership, as the page's header reads it; unknown, it is not.
 */
function StatisticsLoadingBody({
  orgId,
}: {
  readonly orgId: string;
}): JSX.Element {
  const searchParams = useSettingsSearchParams();
  const personal = useOrganizationHeaderModel(orgId)?.isPersonal === true;
  const parsedTab = parseMetricTab(searchParams.get('tab'));
  // A personal organization has no People tab, as in the section.
  const tab = personal && parsedTab === 'people' ? DEFAULT_TAB : parsedTab;
  return (
    <section className="flex flex-col gap-5">
      <div className="contents" inert>
        <StatisticsToolbar
          personal={personal}
          activeTab={tab}
          onTabChange={noop}
          rangeMs={rangeMsForKey(parseRangeKey(searchParams.get('range')))}
          onRangeChange={noop}
          filters={SAMPLE_FILTERS}
        />
      </div>
      <StatisticsTabSkeleton tab={tab} />
    </section>
  );
}

/**
 * The `organization.statistics` route's loading body: the Statistics
 * section as it first renders, its toolbar (inert) above the active tab's
 * skeleton, so the section replaces it in place.
 */
export function OrganizationStatisticsLoadingBody(
  route: SettingsRoute,
): JSX.Element {
  const orgId = route.scope === 'organization' ? route.organizationId : '';
  return <StatisticsLoadingBody orgId={orgId} />;
}
