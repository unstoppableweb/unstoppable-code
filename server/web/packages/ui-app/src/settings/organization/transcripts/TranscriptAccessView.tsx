'use client';

import { useCallback, type JSX } from 'react';
import { ORG_TRANSCRIPT_LIST_DEFAULT_LIMIT } from '@canopy/protocol/canopy-core/core';
import { EmptyStateRow, ErrorBanner } from '@canopy/ui-shared/components';
import { SETTINGS_CARD_GROUP_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';
import { useSettingsClient } from '../../host';
import { useTranscriptsErrorCopy } from './transcripts-errors';
import { AccessEventsSkeleton } from './transcripts-skeleton';
import { AccessEventRow } from './transcripts-views-parts';
import { useLoadMoreSentinel, usePagedList } from './use-paged-list';

/** Access history: who viewed, downloaded, exported or deleted what, newest first. */
export function TranscriptAccessView({
  organizationId,
}: {
  readonly organizationId: string;
}): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useTranscriptsErrorCopy();
  const load = useCallback(
    async (cursor: string | null) => {
      const result = await client.read(
        'organization.transcripts.accessEvents',
        {
          organizationId,
          limit: ORG_TRANSCRIPT_LIST_DEFAULT_LIMIT,
          ...(cursor === null ? {} : { cursor }),
        },
      );
      return { items: result.events, nextCursor: result.nextCursor };
    },
    [client, organizationId],
  );
  const { state, loadMore, retry } = usePagedList(
    organizationId,
    load,
    (event) => event.id,
    (error: unknown) => errorCopy.loadFailure(error),
  );
  const sentinel = useLoadMoreSentinel(
    state.status === 'ready' &&
      state.nextCursor !== null &&
      !state.loadingMore &&
      state.moreFailure === null,
    loadMore,
  );

  if (state.status === 'error')
    return (
      <ErrorBanner
        errorSource="organization-transcripts-access"
        error={state.failure.copy}
        details={state.failure.details}
        onRetry={retry}
      />
    );

  if (state.status === 'loading') return <AccessEventsSkeleton />;

  return (
    <div className="flex flex-col gap-4" data-testid="transcripts-access">
      {state.items.length === 0 ? (
        <EmptyStateRow
          title="No one has viewed or exported transcripts yet."
          testId="transcripts-access-empty"
        />
      ) : (
        <ul className={SETTINGS_CARD_GROUP_CLASS}>
          {state.items.map((event) => (
            <AccessEventRow key={event.id} event={event} />
          ))}
        </ul>
      )}
      {state.moreFailure === null ? null : (
        <ErrorBanner
          errorSource="organization-transcripts-access-more"
          error={state.moreFailure.copy}
          details={state.moreFailure.details}
          onRetry={retry}
        />
      )}
      <div ref={sentinel} aria-hidden="true" />
    </div>
  );
}
