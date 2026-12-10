'use client';

import type { JSX } from 'react';
import type {
  OrgTranscriptAccessEvent,
  OrgTranscriptExport,
} from '@canopy/protocol/canopy-core/core';
import type {
  OrganizationSettingsRoute,
  SettingsRoute,
} from '@canopy/protocol/settings';
import {
  DataTable,
  Skeleton,
  type DataTableColumn,
} from '@canopy/ui-shared/components';
import { SETTINGS_CARD_GROUP_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';
import { SettingsPageColumn } from '../../layout/SettingsPageColumn';
import { PlainTranscriptMessage } from '../../memory/source-transcript-panel';
import {
  SAMPLE_TURN,
  TranscriptSessionHeader,
  TranscriptTurns,
} from './transcript-session-parts';
import { DEFAULT_TRANSCRIPT_RANGE } from './transcripts-format';
import {
  AccessEventRow,
  TRANSCRIPT_EXPORT_COLUMN_HEADS,
  TranscriptExportsTail,
  TranscriptSessionsFilterBar,
  TranscriptViewFrame,
  transcriptSessionColumns,
  transcriptSessionFilterSelects,
} from './transcripts-views-parts';

/**
 * The Transcripts pages' loading skeletons: each view's own parts with
 * plain sample data, under an inert copy of the view tabs, so the loaded
 * view replaces them in place. Nothing here starts a request.
 */

const noop = (): void => undefined;

/** Plain sample rows the loading skeleton measures. */
const SAMPLE_EVENTS: readonly OrgTranscriptAccessEvent[] = [0, 1, 2].map(
  (index) => ({
    id: `00000000-0000-4000-8000-00000000000${index}`,
    type: 'session_viewed',
    occurredAt: '2026-01-01T12:00:00.000Z',
    actor: { id: null, name: 'Sam Lee', formerMember: false },
    subject: { id: null, name: 'Alex Kim', formerMember: false },
    sessionId: null,
    sessionBranchName: 'feature/sample-branch',
    exportRequestedAt: null,
    sessionCount: null,
    format: null,
  }),
);

/** Access history while its first page loads. */
export function AccessEventsSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Loading access history">
      <ul className={SETTINGS_CARD_GROUP_CLASS}>
        {SAMPLE_EVENTS.map((event) => (
          <AccessEventRow key={event.id} event={event} />
        ))}
      </ul>
    </Skeleton>
  );
}

/** A session's turns while its first page loads. */
export function TranscriptTurnsSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Loading transcript">
      <TranscriptTurns
        turns={[SAMPLE_TURN]}
        fallbackMessage={PlainTranscriptMessage}
      />
    </Skeleton>
  );
}

// The table draws its own sample rows while loading and never calls a
// column's render, so the cells need no privacy class here.
const SESSION_COLUMNS = transcriptSessionColumns('');

const EXPORT_COLUMNS: ReadonlyArray<DataTableColumn<OrgTranscriptExport>> =
  Object.values(TRANSCRIPT_EXPORT_COLUMN_HEADS).map((head) => ({
    ...head,
    render: () => null,
  }));

/**
 * Sessions before the first page: the filter bar as it first shows (every
 * filter at "All", Export off) above the table's own loading rows.
 */
function TranscriptSessionsSkeleton(): JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      <div className="contents" inert>
        <TranscriptSessionsFilterBar
          selects={transcriptSessionFilterSelects(null)}
          memberUserId={null}
          projectId={null}
          rangePreset={DEFAULT_TRANSCRIPT_RANGE}
          model={null}
          onMemberChange={noop}
          onProjectChange={noop}
          onRangeChange={noop}
          onModelChange={noop}
          exportDisabled
          onExport={noop}
        />
      </div>
      <DataTable
        caption="Sessions"
        columns={SESSION_COLUMNS}
        rows={[]}
        rowKey={(session) => session.id}
        loading
        breakpoints="container"
      />
    </div>
  );
}

/**
 * Exports before the first page: the table's loading rows, then the view's
 * tail (its load-more sentinel and note).
 */
function TranscriptExportsSkeleton(): JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      <DataTable
        caption="Exports"
        columns={EXPORT_COLUMNS}
        rows={[]}
        rowKey={(item) => item.id}
        loading
        breakpoints="container"
      />
      <TranscriptExportsTail />
    </div>
  );
}

function organizationRoute(route: SettingsRoute): OrganizationSettingsRoute {
  if (route.scope !== 'organization') {
    throw new Error('Transcripts pages render only on organization routes');
  }
  return route;
}

/** `organization.transcripts`: the route's view (Sessions by default). */
export function organizationTranscriptsLoadingBody(
  route: SettingsRoute,
): JSX.Element {
  const view = organizationRoute(route).transcriptsView ?? 'sessions';
  return (
    <TranscriptViewFrame view={view}>
      {view === 'sessions' ? <TranscriptSessionsSkeleton /> : null}
      {view === 'exports' ? <TranscriptExportsSkeleton /> : null}
      {view === 'access' ? <AccessEventsSkeleton /> : null}
    </TranscriptViewFrame>
  );
}

/**
 * `organization.transcripts.session`: the breadcrumb and header with
 * measured placeholders for the branch and its details, over one sample
 * turn. The page's column frames it.
 */
export function organizationTranscriptSessionLoadingBody(
  route: SettingsRoute,
): JSX.Element {
  return (
    // Nested in the route's column, this renders only the column's gaps.
    <SettingsPageColumn>
      <TranscriptSessionHeader
        organizationId={organizationRoute(route).organizationId}
        session={null}
        downloadDisabled
        onDownload={noop}
      />
      <TranscriptTurnsSkeleton />
    </SettingsPageColumn>
  );
}
