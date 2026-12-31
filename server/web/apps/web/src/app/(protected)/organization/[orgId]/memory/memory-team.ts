import { unstable_rethrow } from 'next/navigation';
import type { OrganizationTeamPageData } from '@canopy/protocol/settings';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from '../team-page-data';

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
