import type { JSX } from 'react';
import { OrganizationFeedItemPage } from '@canopy/ui-app/settings/organization/OrganizationFeedItemPage';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadFeedItemPageData } from './feed-item-page-data';

interface TeamFeedItemPageProps {
  params: Promise<{ orgId: string; itemId: string }>;
}

/**
 * `/organization/[orgId]/feed/[itemId]` — a shareable permalink to a single feed item.
 * Validates org membership and that the item resolves in scope, then renders the
 * shared feed page anchored on (and highlighting) the item.
 */
export default async function TeamFeedItemPage({
  params,
}: TeamFeedItemPageProps): Promise<JSX.Element> {
  const { orgId, itemId } = await params;
  const data = await loadFeedItemPageData(orgId, itemId);

  return (
    <OrganizationFeedItemPage
      route={{
        scope: 'organization',
        organizationId: orgId,
        page: 'feed',
        itemId,
      }}
      page={{
        kind: 'organization.feedItem',
        data: { ...toOrganizationTeamPageDto(data), highlightItemId: itemId },
      }}
    />
  );
}
