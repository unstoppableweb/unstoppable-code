'use client';

import type { JSX } from 'react';
import { useSettingsSearchParams } from '../host';
import type { SettingsPageProps } from '../pages/page-props';
import { TeamPage } from './team-page';
import { searchFlagIsSet, teamPagePropsFromData } from './team-page-props';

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
