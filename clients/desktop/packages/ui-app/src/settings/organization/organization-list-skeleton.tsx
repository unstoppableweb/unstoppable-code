'use client';

import type { JSX } from 'react';
import type { OrganizationSummary } from '@canopy/protocol/settings';
import { Skeleton } from '@canopy/ui-shared/components';
import { OrganizationRow } from './organization-row';

const noop = (): void => undefined;

const SAMPLE_ORGANIZATIONS: readonly OrganizationSummary[] = [
  {
    id: 'sample-org-1',
    name: 'Sample organization',
    role: 'OWNER',
    memberCount: 4,
    subTeamCount: 2,
    logoUrl: null,
  },
  {
    id: 'sample-org-2',
    name: 'Another organization',
    role: 'MEMBER',
    memberCount: 3,
    subTeamCount: 1,
    logoUrl: null,
  },
];

export function OrganizationListSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading organizations"
      testId="settings-skeleton-list"
      className="w-full"
    >
      <ul className="flex flex-col gap-3">
        {SAMPLE_ORGANIZATIONS.map((org) => (
          <li key={org.id}>
            <OrganizationRow org={org} onOpen={noop} />
          </li>
        ))}
      </ul>
    </Skeleton>
  );
}

export function OrganizationListLoadingBody(): JSX.Element {
  return (
    <section className="flex flex-col gap-6">
      <OrganizationListSkeleton />
    </section>
  );
}
