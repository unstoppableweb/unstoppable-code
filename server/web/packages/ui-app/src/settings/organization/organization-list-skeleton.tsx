'use client';

import type { JSX } from 'react';
import type { OrganizationSummary } from '@canopy/protocol/settings';
import { Skeleton } from '@canopy/ui-shared/components';
import { OrganizationRow } from './organization-row';

const noop = (): void => undefined;

/** Sample organizations for the loading state: plain, of the loaded shape. */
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

/**
 * The organization list while it loads: the real rows with sample
 * organizations inside `Skeleton`, so skullet measures them into bars in place.
 */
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

/**
 * The `organization.list` route's loading body: the list's own skeleton in
 * the panel's section, so the panel replaces it in place.
 */
export function OrganizationListLoadingBody(): JSX.Element {
  return (
    <section className="flex flex-col gap-6">
      <OrganizationListSkeleton />
    </section>
  );
}
