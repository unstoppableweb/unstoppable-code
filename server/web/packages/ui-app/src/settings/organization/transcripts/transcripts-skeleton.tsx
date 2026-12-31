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

const noop = (): void => undefined;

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

const SESSION_COLUMNS = transcriptSessionColumns('');

const EXPORT_COLUMNS: ReadonlyArray<DataTableColumn<OrgTranscriptExport>> =
  Object.values(TRANSCRIPT_EXPORT_COLUMN_HEADS).map((head) => ({
    ...head,
    render: () => null,
  }));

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

export function organizationTranscriptSessionLoadingBody(
  route: SettingsRoute,
): JSX.Element {
  return (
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
