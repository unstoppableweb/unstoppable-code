'use client';

import type { JSX } from 'react';
import { useSettingsSearchParams } from '../host';
import type { SettingsPageProps } from '../pages/page-props';
import { TeamPage } from './team-page';
import { searchFlagIsSet, teamPagePropsFromData } from './team-page-props';

/**
 * `/organization/[orgId]`: the organization's activity feed, the primary
 * view. `?joined=1` confirms a join instead of leaving the viewer to infer
 * it. The page still honors it, but the web invite accept route no longer
 * sets it: a redemption now lands on `/chat` (CAN-8240).
 */
export function OrganizationFeedPage({
  page,
}: SettingsPageProps<'organization.feed'>): JSX.Element {
  const searchParams = useSettingsSearchParams();
  const justJoined = searchFlagIsSet(searchParams.getAll('joined'), {
    allowRepeated: true,
  });
  return (
    <TeamPage
      key={page.data.detail.id}
      {...teamPagePropsFromData(page.data)}
      activeTab="feed"
      justJoined={justJoined}
    />
  );
}
