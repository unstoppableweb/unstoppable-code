import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { getCurrentSessionUser } from '@/lib/session-user';
import { hasFeedItemPermalink } from '@/lib/settings/organization-page-data';
import { loadTeamPageData, type TeamPageData } from '../../team-page-data';

export async function loadFeedItemPageData(
  orgId: string,
  itemId: string,
): Promise<TeamPageData> {
  const data = await loadTeamPageData(orgId, { allowPersonal: true });

  if (data.orgLapsed) {
    return data;
  }

  const request = new Request('https://canopy.internal/team-feed-item', {
    headers: await headers(),
  });
  const authResult = await getCurrentSessionUser(request);
  if (!authResult.ok) {
    notFound();
  }

  if (!(await hasFeedItemPermalink(authResult.user.id, orgId, itemId))) {
    notFound();
  }

  return data;
}
