'use client';

import { useId, useRef, useState, type JSX } from 'react';
import { SlidersHorizontal } from '@canopy/ui-shared/icons/AppIcons';
import {
  Button,
  Dot,
  FormField,
  Heading,
  Popover,
  SegmentedControl,
  SettingsSelect,
  Surface,
  TabBar,
  type DataTableColumn,
  type SegmentedControlOption,
} from '@canopy/ui-shared/components';
import { classifyPipelineType } from '@canopy/protocol/telemetry';
import type {
  PipelineUsageType,
  TeamUsageResponse,
  TelemetryTimeGranularity,
} from '@canopy/protocol/telemetry';
import type {
  OrganizationMember,
  OrganizationSubTeam,
} from '@canopy/protocol/settings/organization';
import { formatCount, formatDuration, formatTokens, formatUsd } from './format';

/*
 * The Statistics tab's toolbar, panels and table columns: display parts
 * without data reads, kept apart from `TeamStatisticsSection` so its loading
 * skeleton draws the same parts without loading the section.
 */

/** A workflow's kind: routine metadata, so plain text, not a marker. */
const PIPELINE_TYPE_LABEL: Record<PipelineUsageType, string> = {
  bundled: 'Bundled',
  shared: 'Shared',
  project: 'Project',
  private: 'Private',
};

export type MetricTab =
  | 'overview'
  | 'tokens'
  | 'people'
  | 'pipelines'
  | 'tools'
  | 'activity';

const METRIC_TABS: ReadonlyArray<{ key: MetricTab; label: string }> = [
  { key: 'overview', label: 'Overview' },
  { key: 'people', label: 'People' },
  { key: 'tokens', label: 'Tokens' },
  { key: 'pipelines', label: 'Workflows' },
  { key: 'tools', label: 'Tools' },
  { key: 'activity', label: 'Activity' },
];

/** Personal statistics cover one person, so there is no People leaderboard. */
const PERSONAL_METRIC_TABS = METRIC_TABS.filter((tab) => tab.key !== 'people');

const MS_PER_HOUR = 60 * 60 * 1000;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type RangeKey = '1h' | '1d' | '7d' | '30d' | '90d';

export const RANGE_OPTIONS: ReadonlyArray<{
  key: RangeKey;
  ms: number;
  label: string;
}> = [
  { key: '1h', ms: MS_PER_HOUR, label: 'Last 1 hour' },
  { key: '1d', ms: MS_PER_DAY, label: 'Last 1 day' },
  { key: '7d', ms: 7 * MS_PER_DAY, label: 'Last 7 days' },
  { key: '30d', ms: 30 * MS_PER_DAY, label: 'Last 30 days' },
  { key: '90d', ms: 90 * MS_PER_DAY, label: 'Last 90 days' },
];

const GRANULARITY_OPTIONS: ReadonlyArray<{
  value: TelemetryTimeGranularity;
  label: string;
}> = [
  { value: 'hour', label: 'Hourly' },
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
];

// --- URL query defaults (omitted from the URL when a value matches) ---
export const DEFAULT_TAB: MetricTab = 'overview';
export const DEFAULT_SCOPE: 'organization' | 'team' = 'organization';
export const DEFAULT_GRANULARITY: TelemetryTimeGranularity = 'day';
export const DEFAULT_RANGE_KEY: RangeKey = '7d';

/** Validate the `tab` query param, falling back to the default metric tab. */
export function parseMetricTab(value: string | null): MetricTab {
  switch (value) {
    case 'overview':
    case 'tokens':
    case 'people':
    case 'pipelines':
    case 'tools':
    case 'activity':
      return value;
    default:
      return DEFAULT_TAB;
  }
}

/** Validate the `scope` query param, falling back to organization scope. */
export function parseScope(value: string | null): 'organization' | 'team' {
  return value === 'team' ? 'team' : DEFAULT_SCOPE;
}

/** Validate the `gran` query param, falling back to daily granularity. */
export function parseGranularity(
  value: string | null,
): TelemetryTimeGranularity {
  switch (value) {
    case 'hour':
    case 'day':
    case 'week':
      return value;
    default:
      return DEFAULT_GRANULARITY;
  }
}

/** Validate the `range` short key, falling back to the default 7-day range. */
export function parseRangeKey(value: string | null): RangeKey {
  switch (value) {
    case '1h':
    case '1d':
    case '7d':
    case '30d':
    case '90d':
      return value;
    default:
      return DEFAULT_RANGE_KEY;
  }
}

export function rangeMsForKey(key: RangeKey): number {
  const match = RANGE_OPTIONS.find((entry) => entry.key === key);
  if (match) {
    return match.ms;
  }
  // Unreachable in practice (RANGE_OPTIONS covers every RangeKey and callers
  // pass validated keys), but fall back to the configured default range rather
  // than a hard-coded literal so this never drifts if DEFAULT_RANGE_KEY changes.
  const fallback = RANGE_OPTIONS.find(
    (entry) => entry.key === DEFAULT_RANGE_KEY,
  );
  return fallback ? fallback.ms : MS_PER_DAY;
}

export function rangeKeyForMs(ms: number): RangeKey {
  const option = RANGE_OPTIONS.find((entry) => entry.ms === ms);
  return option ? option.key : DEFAULT_RANGE_KEY;
}

/** The Workflows tab's table columns. */
export const PIPELINE_USAGE_COLUMNS: ReadonlyArray<
  DataTableColumn<TeamUsageResponse['pipelines'][number]>
> = [
  {
    key: 'pipeline',
    header: 'Workflow',
    render: (row) => row.pipelineName ?? row.clientPipelineId,
  },
  {
    key: 'type',
    header: 'Type',
    render: (row) =>
      PIPELINE_TYPE_LABEL[classifyPipelineType(row.clientPipelineId)],
  },
  {
    key: 'runs',
    header: 'Runs',
    align: 'right',
    render: (row) => formatCount(row.runCount),
  },
  {
    key: 'agentTime',
    header: 'Agent time',
    align: 'right',
    render: (row) => formatDuration(row.agentTimeMs),
  },
  {
    key: 'cost',
    header: 'Observed usage',
    align: 'right',
    render: (row) => formatUsd(row.totalCostUsd),
  },
  {
    key: 'tokens',
    header: 'Tokens',
    align: 'right',
    render: (row) => formatTokens(row.inputTokens + row.outputTokens),
  },
];

/** The Activity tab's table columns. */
export const ACTIVITY_COLUMNS: ReadonlyArray<
  DataTableColumn<TeamUsageResponse['eventTypeStatusCounts'][number]>
> = [
  {
    key: 'eventType',
    header: 'Event type',
    render: (row) => row.eventType,
  },
  {
    key: 'status',
    header: 'Status',
    render: (row) => row.status,
  },
  {
    key: 'count',
    header: 'Count',
    align: 'right',
    render: (row) => formatCount(row.count),
  },
];

export interface StatisticsToolbarProps {
  readonly personal: boolean;
  readonly activeTab: MetricTab;
  readonly onTabChange: (tab: MetricTab) => void;
  readonly rangeMs: number;
  readonly onRangeChange: (ms: number) => void;
  readonly filters: Omit<FilterPopoverProps, 'personal'>;
}

/** Six peer views: page tabs, with the range and filter beneath. */
export function StatisticsToolbar({
  personal,
  activeTab,
  onTabChange,
  rangeMs,
  onRangeChange,
  filters,
}: StatisticsToolbarProps): JSX.Element {
  return (
    <div className="flex flex-col gap-3">
      <TabBar
        items={(personal ? PERSONAL_METRIC_TABS : METRIC_TABS).map((tab) => ({
          id: tab.key,
          label: tab.label,
          dataTestId: `usage-metric-tab-${tab.key}`,
        }))}
        value={activeTab}
        onChange={onTabChange}
        label="Usage metrics"
        scrollable
        dataTestId="usage-metric-tabs"
      />

      <div className="flex items-center justify-end gap-2">
        <SelectControl
          label="Range"
          value={String(rangeMs)}
          testId="usage-range-select"
          onChange={(value) => onRangeChange(Number(value))}
          options={RANGE_OPTIONS.map((option) => ({
            value: String(option.ms),
            label: option.label,
          }))}
        />

        <FilterPopover {...filters} personal={personal} />
      </div>
    </div>
  );
}

export interface FilterPopoverProps {
  scope: 'organization' | 'team';
  onScopeChange: (scope: 'organization' | 'team') => void;
  teamId: string;
  onTeamChange: (teamId: string) => void;
  subTeams: readonly OrganizationSubTeam[];
  granularity: TelemetryTimeGranularity;
  onGranularityChange: (granularity: TelemetryTimeGranularity) => void;
  userId: string;
  onUserChange: (userId: string) => void;
  members: readonly OrganizationMember[];
  /** Offer granularity only: personal statistics have no team or person scope. */
  personal: boolean;
  /** Replay-privacy class for the Person select, which lists member names. */
  blockClassName: string;
  /**
   * Renders the active-filter dot when a collapsed popover filter
   * (scope / granularity / person) is off its default. Range is excluded — it
   * is a visible standalone control, so it never drives the dot on its own.
   */
  hasActiveFilters: boolean;
}

/**
 * Collapses the Scope / Granularity / Person filters behind a single icon
 * trigger so the tab-bar row stays a clean single line. The shared `Popover`
 * owns focus, Escape, outside presses (its selects' menus count as inside)
 * and focus return. A small dot on the trigger signals when one of these
 * collapsed filters is non-default; range lives outside the popover and is
 * excluded.
 */
function FilterPopover({
  scope,
  onScopeChange,
  teamId,
  onTeamChange,
  subTeams,
  granularity,
  onGranularityChange,
  userId,
  onUserChange,
  members,
  hasActiveFilters,
  personal,
  blockClassName,
}: FilterPopoverProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  return (
    <div className="relative">
      <Button
        ref={triggerRef}
        size="compact"
        iconOnly
        variant="ghost"
        onClick={() => setOpen((prev) => !prev)}
        aria-label="Filters"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="usage-filters-panel"
        data-testid="usage-filters-trigger"
      >
        <SlidersHorizontal size={14} aria-hidden="true" />
        {hasActiveFilters && (
          <Dot
            tone="filter"
            data-testid="usage-filters-active-dot"
            className="absolute right-0.5 top-0.5"
          />
        )}
      </Button>

      <Popover
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-right"
        gap={8}
        id="usage-filters-panel"
        aria-label="Filters"
        data-testid="usage-controls"
      >
        <div className="flex flex-col gap-3">
          {!personal && (
            <SelectControl
              stacked
              label="Scope"
              value={scope}
              testId="usage-scope-select"
              onChange={(value) =>
                onScopeChange(value === 'team' ? 'team' : 'organization')
              }
              options={[
                { value: 'organization', label: 'Whole organization' },
                { value: 'team', label: 'Specific team' },
              ]}
            />
          )}

          {!personal && scope === 'team' && (
            <SelectControl
              stacked
              label="Team"
              value={teamId}
              testId="usage-team-select"
              onChange={onTeamChange}
              options={[
                { value: '', label: 'Select a team…' },
                ...subTeams.map((team) => ({
                  value: team.id,
                  label: team.name,
                })),
              ]}
            />
          )}

          <SelectControl
            stacked
            label="Granularity"
            value={granularity}
            testId="usage-granularity-select"
            onChange={(value) => {
              if (value === 'hour' || value === 'day' || value === 'week') {
                onGranularityChange(value);
              }
            }}
            options={GRANULARITY_OPTIONS.map((option) => ({
              value: option.value,
              label: option.label,
            }))}
          />

          {!personal && (
            <SelectControl
              stacked
              label="Person"
              value={userId}
              testId="usage-user-select"
              selectClassName={blockClassName}
              onChange={onUserChange}
              options={[
                { value: '', label: 'Everyone' },
                ...members.map((member) => ({
                  value: member.id,
                  label: member.name,
                })),
              ]}
            />
          )}
        </div>
      </Popover>
    </div>
  );
}

interface SelectControlProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: ReadonlyArray<{ value: string; label: string }>;
  testId: string;
  /**
   * Stacks the label above a full-width select instead of the default inline
   * label-beside-select layout. Used inside the narrow filter popover.
   */
  stacked?: boolean;
  /** Extra classes for the `<select>` (for example replay privacy). */
  selectClassName?: string;
}

function SelectControl({
  label,
  value,
  onChange,
  options,
  testId,
  stacked = false,
  selectClassName = '',
}: SelectControlProps): JSX.Element {
  const labelId = useId();
  if (stacked) {
    return (
      <FormField label={label}>
        {(control) => (
          <div className="relative flex">
            <SettingsSelect
              {...control}
              value={value}
              onValueChange={onChange}
              data-testid={testId}
              width="fill"
              replayPrivacy={{ blockClassName: selectClassName }}
              options={options}
            />
          </div>
        )}
      </FormField>
    );
  }
  // A toolbar filter: the name sits beside its dropdown on one line.
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium fg-secondary">
      <span id={labelId}>{label}</span>
      <div className="relative inline-flex">
        <SettingsSelect
          aria-labelledby={labelId}
          value={value}
          onValueChange={onChange}
          data-testid={testId}
          width="control"
          replayPrivacy={{ blockClassName: selectClassName }}
          options={options}
        />
      </div>
    </span>
  );
}

interface DimToggleProps {
  value: 'provider' | 'model';
  onChange: (value: 'provider' | 'model') => void;
  testId?: string;
}

export function DimToggle({
  value,
  onChange,
  testId,
}: DimToggleProps): JSX.Element {
  return (
    <SegmentedControl
      label="Group by"
      semantics="toggle"
      width="content"
      dataTestId={testId}
      value={value}
      onChange={onChange}
      options={DIM_OPTIONS}
    />
  );
}

const DIM_OPTIONS: readonly SegmentedControlOption<'provider' | 'model'>[] = [
  { value: 'provider', label: 'Provider' },
  { value: 'model', label: 'Model' },
];

interface StatisticsPanelProps {
  title: string;
  subtitle?: string;
  action?: JSX.Element;
  children: JSX.Element;
  testId?: string;
}

/** A titled statistics card: a chart or a table, with an optional action. */
export function StatisticsPanel({
  title,
  subtitle,
  action,
  children,
  testId,
}: StatisticsPanelProps): JSX.Element {
  return (
    <Surface
      variant="elevated"
      corner="16"
      padding="default"
      data-testid={testId}
    >
      <div className="pb-3 flex items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <Heading level={3} variant="title">
            {title}
          </Heading>
          {subtitle ? <p className="text-xs fg-secondary">{subtitle}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </Surface>
  );
}
