import { unstable_rethrow } from 'next/navigation';
import type { OrganizationTeamPageData } from '@canopy/protocol/settings';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from '../team-page-data';

/**
 * The org header the memory pages share with the other organization tabs.
 * Reads through the request-cached team loader, so the page and any other
 * reader in the request share one navigation read; callers start it beside
 * their memory reads. A read that throws leaves the header out rather than
 * failing the page. Next's not-found and redirect signals still propagate,
 * so a viewer the team loader rejects gets the same 404 the memory gate
 * gives a non-member.
 */
export async function loadMemoryTeam(
  orgId: string,
): Promise<OrganizationTeamPageData | undefined> {
  try {
    return toOrganizationTeamPageDto(
      await loadTeamPageData(orgId, { allowPersonal: true }),
    );
  } catch (error) {
    unstable_rethrow(error);
    return undefined;
  }
}
