'use client';

import { useCallback, useState, type JSX } from 'react';
import type { OrgTranscriptSessionSummary } from '@canopy/protocol/canopy-core/core';
import { ErrorBanner, Notice } from '@canopy/ui-shared/components';
import {
  useSettingsErrorCopy,
  useSettingsAccessLostRefresh,
  type KnownSettingsError,
} from '../../errors';
import { useSettingsClient, useSettingsDownloadFile } from '../../host';
import { SettingsPageColumn } from '../../layout/SettingsPageColumn';
import { MarkdownTranscriptMessage } from '../../memory/SourceTranscriptView';
import type { SettingsPageProps } from '../../pages/page-props';
import {
  TRANSCRIPTS_DOWNLOAD_FAILED_COPY,
  TRANSCRIPTS_LOAD_ERRORS,
  downloadFailureCopy,
} from './transcripts-errors';
import { sessionDownloadPath } from './transcripts-format';
import {
  TranscriptSessionHeader,
  TranscriptTurns,
  type DownloadFormat,
} from './transcript-session-parts';
import { TranscriptTurnsSkeleton } from './transcripts-skeleton';
import { useLoadMoreSentinel, usePagedList } from './use-paged-list';

const SESSION_NOT_FOUND_COPY =
  "This session isn't available. It may no longer be shared with the organization.";

const SESSION_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  ...TRANSCRIPTS_LOAD_ERRORS,
  { code: 'not_found', copy: SESSION_NOT_FOUND_COPY },
];

/**
 * `/organization/[orgId]/transcripts/sessions/[sessionId]`: one shared
 * session, owners only. The transcript loads on mount through
 * `organization.transcripts.session` (the first page records the view) and
 * further turns load as the reader scrolls. Download offers Markdown and
 * JSONL through the host's download port.
 */
export function OrganizationTranscriptSessionPage({
  page,
}: SettingsPageProps<'organization.transcripts.session'>): JSX.Element {
  const { team, sessionId } = page.data;
  const organizationId = team.detail.id;
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy('organization-transcripts');
  const refreshOnAccessLost = useSettingsAccessLostRefresh();
  const downloadFile = useSettingsDownloadFile();
  const [session, setSession] = useState<OrgTranscriptSessionSummary | null>(
    null,
  );
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);

  const load = useCallback(
    async (cursor: string | null) => {
      const result = await client.read('organization.transcripts.session', {
        organizationId,
        sessionId,
        ...(cursor === null ? {} : { turnsCursor: cursor }),
      });
      setSession(result.session);
      return { items: result.turns, nextCursor: result.nextTurnsCursor };
    },
    [client, organizationId, sessionId],
  );
  const toFailure = useCallback(
    (error: unknown) => {
      refreshOnAccessLost(error);
      return errorCopy.loadFailure(error, SESSION_KNOWN_ERRORS);
    },
    [errorCopy, refreshOnAccessLost],
  );
  const { state, loadMore, retry } = usePagedList(
    `${organizationId}/${sessionId}`,
    load,
    (turn) => turn.id,
    toFailure,
  );
  const sentinel = useLoadMoreSentinel(
    state.status === 'ready' &&
      state.nextCursor !== null &&
      !state.loadingMore &&
      state.moreFailure === null,
    loadMore,
  );

  const download = async (format: DownloadFormat): Promise<void> => {
    setDownloadNotice(null);
    if (downloadFile === null || session === null) {
      setDownloadNotice(TRANSCRIPTS_DOWNLOAD_FAILED_COPY);
      return;
    }
    const date = session.lastActivityAt.slice(0, 10);
    const result = await downloadFile({
      path: sessionDownloadPath(organizationId, sessionId, format),
      suggestedName: `${session.branchName}-${date}.${format}`,
    });
    setDownloadNotice(downloadFailureCopy(result));
  };

  return (
    <SettingsPageColumn as="main" width="wide">
      <TranscriptSessionHeader
        organizationId={organizationId}
        session={session}
        downloadDisabled={session === null || downloadFile === null}
        onDownload={(format): void => void download(format)}
      />
      {downloadNotice === null ? null : (
        <Notice
          intent="destructive"
          errorSource="organization-transcripts-session-download"
          onDismiss={(): void => setDownloadNotice(null)}
        >
          {downloadNotice}
        </Notice>
      )}
      {state.status === 'error' ? (
        <ErrorBanner
          errorSource="organization-transcripts-session"
          error={state.failure.copy}
          details={state.failure.details}
          onRetry={retry}
        />
      ) : null}
      {state.status === 'loading' ? <TranscriptTurnsSkeleton /> : null}
      {state.status === 'ready' ? (
        <>
          <TranscriptTurns
            turns={state.items}
            fallbackMessage={MarkdownTranscriptMessage}
          />
          {state.moreFailure === null ? null : (
            <ErrorBanner
              errorSource="organization-transcripts-session-more"
              error={state.moreFailure.copy}
              details={state.moreFailure.details}
              onRetry={retry}
            />
          )}
          <div ref={sentinel} aria-hidden="true" />
        </>
      ) : null}
    </SettingsPageColumn>
  );
}
