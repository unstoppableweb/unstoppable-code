'use client';

import type { JSX } from 'react';
import {
  settingsRouteToPath,
  type OrganizationDigestsPageData,
} from '@canopy/protocol/settings';
import { DigestAutoRefresh } from './digest-auto-refresh';
import { DigestList } from './digest-list';
import { DigestRequestForm } from './digest-request-form';
import { DigestRequestUnavailable } from './digest-request-unavailable';
import { isDigestWorkInFlight } from './digest-work-state';
import { Heading } from '@canopy/ui-shared/components';

export interface OrganizationDigestArchiveProps {
  organizationId: string;
  archive: OrganizationDigestsPageData['archive'];
}

export function OrganizationDigestArchive({
  organizationId,
  archive,
}: OrganizationDigestArchiveProps): JSX.Element | null {
  if (archive === null) return null;
  const { digests, request } = archive;

  return (
    <div className="flex flex-col gap-4" data-testid="org-digests-page">
      {request?.status === 'unavailable' && (
        <DigestRequestUnavailable testIdPrefix="team" />
      )}
      {request?.status === 'ok' && (
        <DigestRequestForm
          owner={{ kind: 'organization', organizationId }}
          testIdPrefix="team"
          credits={request.credits}
        />
      )}
      <div className="pt-1 flex flex-col gap-3">
        <Heading
          level={3}
          variant="title"
          data-testid="org-digest-archive-heading"
        >
          Past digests
        </Heading>
        <DigestList
          digests={digests}
          basePath={settingsRouteToPath({
            scope: 'organization',
            organizationId,
            page: 'digests',
          })}
          emptyMessage="No digests yet. Once a period with shared organization activity closes, the digest will appear here."
        />
      </div>
      <DigestAutoRefresh active={isDigestWorkInFlight(digests)} />
    </div>
  );
}
