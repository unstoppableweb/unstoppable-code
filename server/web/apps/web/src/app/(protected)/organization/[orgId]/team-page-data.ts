import { cache } from 'react';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { isUuid } from '@/lib/uuid';
import { isMobileUserAgent } from '@/lib/mobile-user-agent';
import {
  loadOrganizationSettingsNavData,
  loadSettingsNavViewer,
} from '@/lib/settings-nav/load-organization-settings-nav-model';
import {
  readOrganizationTeamPageData,
  type TeamPageData,
} from '@/lib/settings/organization-team-page-data';

export type { TeamPageData };

export const loadTeamPageData = cache(
  async (
    orgId: string,
    options: { allowPersonal?: boolean } = {},
  ): Promise<TeamPageData> => {
    if (!isUuid(orgId)) {
      notFound();
    }

    const requestHeaders = await headers();
    const mobileBrowser = isMobileUserAgent(requestHeaders.get('user-agent'));
    const user = await loadSettingsNavViewer();
    if (!user) {
      notFound();
    }

    const result = await readOrganizationTeamPageData(user, orgId, {
      allowPersonal: options.allowPersonal,
      mobileBrowser,
      readNavigation: (_viewer, id) => loadOrganizationSettingsNavData(id),
    });
    if (result.status !== 'ok') {
      notFound();
    }
    return result.data;
  },
);
