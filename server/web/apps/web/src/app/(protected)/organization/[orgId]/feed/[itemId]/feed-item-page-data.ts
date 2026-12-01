import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { getCurrentSessionUser } from '@/lib/session-user';
import { hasFeedItemPermalink } from '@/lib/settings/organization-page-data';
import { loadTeamPageData, type TeamPageData } from '../../team-page-data';

/**
 * Loader for `/organization/[orgId]/feed/[itemId]` permalinks. Reuses
 * {@link loadTeamPageData} for org UUID / membership / feature-flag gating, then
 * confirms the requested feed item resolves within the viewer's scope — a miss
 * (unknown id, or an item outside this org) surfaces as `notFound()` rather than
 * rendering an empty permalink.
 */
export async function loadFeedItemPageData(
  orgId: string,
  itemId: string,
): Promise<TeamPageData> {
  const data = await loadTeamPageData(orgId, { allowPersonal: true });

  // A lapsed org renders the lapsed panel instead of the feed, so there is no
  // permalink to validate (CAN-2311). Returning early is also what keeps this
  // route off the 404 path: `resolveFeedScope` throws a `TeamServiceError`
  // for a lapsed org, which the permalink check reports as a miss.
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
