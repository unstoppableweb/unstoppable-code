'use client';

import { useCallback, useMemo, useState, type JSX } from 'react';
import {
  ORG_TRANSCRIPT_SESSIONS_DEFAULT_LIMIT,
  type OrgTranscriptFilterOptions,
} from '@canopy/protocol/canopy-core/core';
import { DataTable, ErrorBanner } from '@canopy/ui-shared/components';
import {
  useSettingsClient,
  useSettingsPrivacy,
  useSettingsRouter,
} from '../../host';
import {
  ExportTranscriptsDialog,
  type TranscriptExportFilters,
} from './ExportTranscriptsDialog';
import { useTranscriptsErrorCopy } from './transcripts-errors';
import {
  DEFAULT_TRANSCRIPT_RANGE,
  transcriptRangeForPreset,
  transcriptSessionHref,
  transcriptsViewHref,
  type TranscriptRangePreset,
} from './transcripts-format';
import {
  ALL_TRANSCRIPTS,
  TranscriptSessionsFilterBar,
  transcriptSessionColumns,
  transcriptSessionFilterSelects,
} from './transcripts-views-parts';
import { useLoadMoreSentinel, usePagedList } from './use-paged-list';
import { useTranscriptExportsStatus } from './use-transcript-exports-status';

export interface TranscriptSessionsViewProps {
  readonly organizationId: string;
  /** From page data: false when this server has no export storage. */
  readonly storageAvailable: boolean;
}

/**
 * Sessions: the filter bar (member, project, date range, model) with
 * Export, and the table of matching sessions, 50 at a time as the reader
 * scrolls. Each row opens the session.
 */
export function TranscriptSessionsView({
  organizationId,
  storageAvailable,
}: TranscriptSessionsViewProps): JSX.Element {
  const client = useSettingsClient();
  const router = useSettingsRouter();
  const errorCopy = useTranscriptsErrorCopy();
  const { maskClassName } = useSettingsPrivacy();
  const [rangePreset, setRangePreset] = useState<TranscriptRangePreset>(
    DEFAULT_TRANSCRIPT_RANGE,
  );
  const [memberUserId, setMemberUserId] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [filterOptions, setFilterOptions] =
    useState<OrgTranscriptFilterOptions | null>(null);
  const [exporting, setExporting] = useState(false);
  const exportsStatus = useTranscriptExportsStatus(organizationId);

  const filters = useMemo(
    (): TranscriptExportFilters => ({
      range: transcriptRangeForPreset(rangePreset),
      memberUserId,
      projectId,
      model,
    }),
    [rangePreset, memberUserId, projectId, model],
  );

  // The first page asks for the filter options once, on mount.
  const [optionsRequested, setOptionsRequested] = useState(false);
  const load = useCallback(
    async (cursor: string | null) => {
      const includeFilterOptions = !optionsRequested && cursor === null;
      const result = await client.read('organization.transcripts.sessions', {
        organizationId,
        from: filters.range.from,
        to: filters.range.to,
        ...(filters.memberUserId === null
          ? {}
          : { memberUserId: filters.memberUserId }),
        ...(filters.projectId === null ? {} : { projectId: filters.projectId }),
        ...(filters.model === null ? {} : { model: filters.model }),
        ...(cursor === null ? {} : { cursor }),
        limit: ORG_TRANSCRIPT_SESSIONS_DEFAULT_LIMIT,
        ...(includeFilterOptions ? { includeFilterOptions: true } : {}),
      });
      if (result.filterOptions !== undefined) {
        setFilterOptions(result.filterOptions);
        setOptionsRequested(true);
      }
      return { items: result.sessions, nextCursor: result.nextCursor };
    },
    [client, organizationId, filters, optionsRequested],
  );
  const key = `${organizationId}|${filters.range.from}|${filters.range.to}|${memberUserId ?? ''}|${projectId ?? ''}|${model ?? ''}`;
  const { state, loadMore, retry } = usePagedList(
    key,
    load,
    (session) => session.id,
    (error: unknown) => errorCopy.loadFailure(error),
  );
  const sentinel = useLoadMoreSentinel(
    state.status === 'ready' &&
      state.nextCursor !== null &&
      !state.loadingMore &&
      state.moreFailure === null,
    loadMore,
  );

  const selects = useMemo(
    () => transcriptSessionFilterSelects(filterOptions),
    [filterOptions],
  );
  const columns = useMemo(
    () => transcriptSessionColumns(maskClassName),
    [maskClassName],
  );

  const memberLabel =
    selects.members.find(
      (option) => option.value === (memberUserId ?? ALL_TRANSCRIPTS),
    )?.label ?? 'All members';
  const projectLabel =
    selects.projects.find(
      (option) => option.value === (projectId ?? ALL_TRANSCRIPTS),
    )?.label ?? 'All projects';
  const exportDisabled =
    !storageAvailable ||
    exportsStatus.status !== 'ready' ||
    !exportsStatus.storageAvailable ||
    exportsStatus.activeExport;

  return (
    <div className="flex flex-col gap-4" data-testid="transcripts-sessions">
      <TranscriptSessionsFilterBar
        selects={selects}
        memberUserId={memberUserId}
        projectId={projectId}
        rangePreset={rangePreset}
        model={model}
        onMemberChange={setMemberUserId}
        onProjectChange={setProjectId}
        onRangeChange={setRangePreset}
        onModelChange={setModel}
        exportDisabled={exportDisabled}
        onExport={(): void => setExporting(true)}
      />

      {state.status === 'error' ? (
        <ErrorBanner
          errorSource="organization-transcripts-sessions"
          error={state.failure.copy}
          details={state.failure.details}
          onRetry={retry}
        />
      ) : (
        <DataTable
          caption="Sessions"
          columns={columns}
          rows={state.status === 'ready' ? state.items : []}
          rowKey={(session) => session.id}
          loading={state.status === 'loading'}
          emptyLabel="No shared sessions match these filters."
          onRowActivate={(session): void =>
            router.push(transcriptSessionHref(organizationId, session.id))
          }
          breakpoints="container"
          testId="transcripts-sessions-table"
        />
      )}
      {state.status === 'ready' && state.moreFailure !== null ? (
        <ErrorBanner
          errorSource="organization-transcripts-sessions-more"
          error={state.moreFailure.copy}
          details={state.moreFailure.details}
          onRetry={retry}
        />
      ) : null}
      <div ref={sentinel} aria-hidden="true" />

      {exporting ? (
        <ExportTranscriptsDialog
          organizationId={organizationId}
          filters={filters}
          memberLabel={memberLabel}
          projectLabel={projectLabel}
          onClose={(): void => setExporting(false)}
          onStarted={(): void => {
            setExporting(false);
            router.push(transcriptsViewHref(organizationId, 'exports'));
          }}
        />
      ) : null}
    </div>
  );
}
