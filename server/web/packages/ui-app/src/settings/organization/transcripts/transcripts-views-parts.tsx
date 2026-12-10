'use client';

import type { JSX, ReactNode, Ref } from 'react';
import type {
  OrgTranscriptAccessEvent,
  OrgTranscriptExport,
  OrgTranscriptFilterOptions,
  OrgTranscriptSessionSummary,
} from '@canopy/protocol/canopy-core/core';
import type { OrganizationTranscriptView } from '@canopy/protocol/settings';
import {
  Badge,
  Button,
  DisplayAvatar,
  SettingsSelect,
  TabBar,
  type DataTableColumn,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { SETTINGS_CARD_ROW_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';
import { withPrivacyClass } from '../../account/privacy-class';
import { useSettingsPrivacy } from '../../host';
import {
  TRANSCRIPT_RANGE_PRESETS,
  accessEventSentence,
  formatCount,
  formatTranscriptActivity,
  formatTranscriptCost,
  memberName,
  transcriptRangeLabel,
  type TranscriptRangePreset,
} from './transcripts-format';

/**
 * The Transcripts views' display parts, so each view and its loading
 * skeleton draw the same ones. Reads and actions stay in the views.
 */

const VIEWS: ReadonlyArray<{
  readonly key: OrganizationTranscriptView;
  readonly label: string;
}> = [
  { key: 'sessions', label: 'Sessions' },
  { key: 'exports', label: 'Exports' },
  { key: 'access', label: 'Access history' },
];

const noop = (): void => undefined;

/**
 * A Transcripts view under the organization page header: the Sessions /
 * Exports / Access history tabs, then the view. Without `onViewChange` the
 * tabs are an inert copy, for the view's loading skeleton.
 */
export function TranscriptViewFrame({
  view,
  onViewChange,
  children,
}: {
  readonly view: OrganizationTranscriptView;
  readonly onViewChange?: (next: OrganizationTranscriptView) => void;
  readonly children: ReactNode;
}): JSX.Element {
  const tabs = (
    <TabBar
      items={VIEWS.map((entry) => ({
        id: entry.key,
        label: entry.label,
        dataTestId: `transcripts-views-tab-${entry.key}`,
      }))}
      value={view}
      onChange={onViewChange ?? noop}
      label="Transcripts views"
      scrollable
      dataTestId="transcripts-views-tabs"
    />
  );
  return (
    <div
      className="flex flex-col gap-6"
      data-testid={onViewChange === undefined ? undefined : 'transcripts-view'}
    >
      {onViewChange === undefined ? (
        <div className="contents" inert>
          {tabs}
        </div>
      ) : (
        tabs
      )}
      {children}
    </div>
  );
}

/** The member cell: avatar with initials, the name, and "Former member". */
export function TranscriptMemberCell({
  member,
}: {
  readonly member: OrgTranscriptSessionSummary['member'];
}): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  const name = memberName(member);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <DisplayAvatar
        name={name}
        size="md"
        replayBlocked={blockClassName !== ''}
      />
      <span className={withPrivacyClass('min-w-0 truncate', blockClassName)}>
        {name}
      </span>
      {member.formerMember && member.name !== null ? (
        <Badge tone="neutral" muted>
          Former member
        </Badge>
      ) : null}
    </span>
  );
}

/** The Sessions table's columns. */
export function transcriptSessionColumns(
  maskClassName: string,
): ReadonlyArray<DataTableColumn<OrgTranscriptSessionSummary>> {
  return [
    {
      key: 'member',
      header: 'Member',
      rowHeader: true,
      render: (session) => <TranscriptMemberCell member={session.member} />,
    },
    {
      key: 'project',
      header: 'Project · branch',
      overflow: 'truncate',
      render: (session) => (
        <span className="flex min-w-0 items-baseline gap-2">
          <span className={withPrivacyClass('truncate', maskClassName)}>
            {session.project.name}
          </span>
          <span
            className={withPrivacyClass(
              'truncate font-mono text-xs fg-secondary',
              maskClassName,
            )}
          >
            {session.branchName}
          </span>
        </span>
      ),
    },
    {
      key: 'lastActivity',
      header: 'Last activity',
      overflow: 'nowrap',
      render: (session) => formatTranscriptActivity(session.lastActivityAt),
    },
    {
      key: 'turns',
      header: 'Turns',
      align: 'right',
      showFrom: 'md',
      render: (session) => formatCount(session.turnCount),
    },
    {
      key: 'model',
      header: 'Model',
      overflow: 'truncate',
      showFrom: 'lg',
      render: (session) => session.model ?? '—',
    },
    {
      key: 'cost',
      header: 'Cost',
      align: 'right',
      showFrom: 'md',
      render: (session) => formatTranscriptCost(session.totalCostUsd),
    },
    {
      key: 'status',
      header: 'Status',
      render: (session) =>
        session.status === 'failed' ? (
          <Badge tone="danger">Failed</Badge>
        ) : (
          <Badge tone="success">Done</Badge>
        ),
    },
  ];
}

/** The filter value that applies no filter. */
export const ALL_TRANSCRIPTS = 'all';

export interface TranscriptSessionFilterSelects {
  readonly members: readonly SettingsSelectOption[];
  readonly projects: readonly SettingsSelectOption[];
  readonly ranges: readonly SettingsSelectOption[];
  readonly models: readonly SettingsSelectOption[];
}

/** The filter bar's options; before the first page only "All" for each. */
export function transcriptSessionFilterSelects(
  filterOptions: OrgTranscriptFilterOptions | null,
): TranscriptSessionFilterSelects {
  return {
    members: [
      { value: ALL_TRANSCRIPTS, label: 'All members' },
      ...(filterOptions?.members ?? []).map((member) => ({
        value: member.id,
        label: memberName(member),
      })),
    ],
    projects: [
      { value: ALL_TRANSCRIPTS, label: 'All projects' },
      ...(filterOptions?.projects ?? []).map((project) => ({
        value: project.id,
        label: project.name,
      })),
    ],
    ranges: TRANSCRIPT_RANGE_PRESETS.map((preset) => ({
      value: String(preset),
      label: transcriptRangeLabel(preset),
    })),
    models: [
      { value: ALL_TRANSCRIPTS, label: 'Any model' },
      ...(filterOptions?.models ?? []).map((value) => ({
        value,
        label: value,
      })),
    ],
  };
}

export interface TranscriptSessionsFilterBarProps {
  readonly selects: TranscriptSessionFilterSelects;
  readonly memberUserId: string | null;
  readonly projectId: string | null;
  readonly rangePreset: TranscriptRangePreset;
  readonly model: string | null;
  readonly onMemberChange: (memberUserId: string | null) => void;
  readonly onProjectChange: (projectId: string | null) => void;
  readonly onRangeChange: (preset: TranscriptRangePreset) => void;
  readonly onModelChange: (model: string | null) => void;
  readonly exportDisabled: boolean;
  readonly onExport: () => void;
}

/** Sessions' filters (member, project, date range, model) and Export. */
export function TranscriptSessionsFilterBar({
  selects,
  memberUserId,
  projectId,
  rangePreset,
  model,
  onMemberChange,
  onProjectChange,
  onRangeChange,
  onModelChange,
  exportDisabled,
  onExport,
}: TranscriptSessionsFilterBarProps): JSX.Element {
  const { blockClassName, maskClassName } = useSettingsPrivacy();
  const orNull = (value: string): string | null =>
    value === ALL_TRANSCRIPTS ? null : value;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <SettingsSelect
        aria-label="Member"
        width="fit"
        options={selects.members}
        value={memberUserId ?? ALL_TRANSCRIPTS}
        onValueChange={(value): void => onMemberChange(orNull(value))}
        replayPrivacy={{ blockClassName }}
        data-testid="transcripts-filter-member"
      />
      <SettingsSelect
        aria-label="Project"
        width="fit"
        options={selects.projects}
        value={projectId ?? ALL_TRANSCRIPTS}
        onValueChange={(value): void => onProjectChange(orNull(value))}
        replayPrivacy={{ maskClassName }}
        data-testid="transcripts-filter-project"
      />
      <SettingsSelect
        aria-label="Date range"
        width="fit"
        options={selects.ranges}
        value={String(rangePreset)}
        onValueChange={(value): void => {
          const preset = TRANSCRIPT_RANGE_PRESETS.find(
            (candidate) => String(candidate) === value,
          );
          if (preset !== undefined) onRangeChange(preset);
        }}
        data-testid="transcripts-filter-range"
      />
      <SettingsSelect
        aria-label="Model"
        width="fit"
        options={selects.models}
        value={model ?? ALL_TRANSCRIPTS}
        onValueChange={(value): void => onModelChange(orNull(value))}
        data-testid="transcripts-filter-model"
      />
      <Button
        variant="primary"
        size="compact"
        className="ml-auto"
        disabled={exportDisabled}
        onClick={onExport}
        data-testid="transcripts-export"
      >
        Export
      </Button>
    </div>
  );
}

/**
 * The Exports table's columns without their cells, so the loading skeleton
 * draws the same heads and widths the view's table does.
 */
export const TRANSCRIPT_EXPORT_COLUMN_HEADS = {
  export: { key: 'export', header: 'Export', overflow: 'wrap' },
  requested: { key: 'requested', header: 'Requested', showFrom: 'sm' },
  status: { key: 'status', header: 'Status', overflow: 'wrap' },
  actions: {
    key: 'actions',
    header: 'Actions',
    headerHidden: true,
    align: 'right',
  },
} as const satisfies Record<
  string,
  Omit<DataTableColumn<OrgTranscriptExport>, 'render'>
>;

/** What follows the Exports table: its load-more sentinel and its note. */
export function TranscriptExportsTail({
  sentinelRef,
}: {
  /** The load-more sentinel; the skeleton draws it without one. */
  readonly sentinelRef?: Ref<HTMLDivElement>;
}): JSX.Element {
  return (
    <>
      {/* Zero height, but a flex item, so the gap above the note matches. */}
      <div ref={sentinelRef} aria-hidden="true" />
      <p className="text-xs text-pretty fg-secondary">
        Any owner can download a Ready export. Only one export can run at a time
        per organization, so Export is off while one is preparing.
      </p>
    </>
  );
}

/** One access history row: who did what, and when. */
export function AccessEventRow({
  event,
}: {
  readonly event: OrgTranscriptAccessEvent;
}): JSX.Element {
  const { blockClassName, maskClassName } = useSettingsPrivacy();
  const sentence = accessEventSentence(event);
  return (
    <li
      className={SETTINGS_CARD_ROW_CLASS}
      data-testid={`transcripts-access-event-${event.id}`}
    >
      <p className="min-w-0 text-s text-pretty fg-primary">
        <span className={withPrivacyClass('font-medium', blockClassName)}>
          {memberName(event.actor)}
        </span>{' '}
        <span className={withPrivacyClass('fg-secondary', blockClassName)}>
          {sentence.before}
        </span>
        {sentence.branch === null ? null : (
          <>
            {' '}
            <code
              className={withPrivacyClass(
                'font-mono text-xs fg-secondary',
                maskClassName,
              )}
            >
              {sentence.branch}
            </code>
          </>
        )}
        {sentence.after === '' ? null : (
          <span className="fg-secondary"> {sentence.after}</span>
        )}
      </p>
      <span className="shrink-0 text-xs whitespace-nowrap fg-tertiary">
        {formatTranscriptActivity(event.occurredAt)}
      </span>
    </li>
  );
}
