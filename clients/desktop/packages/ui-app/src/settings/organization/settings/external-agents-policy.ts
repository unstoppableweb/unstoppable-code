import type { OrganizationDetail } from '@canopy/protocol/settings/organization';

export function canManageOrganizationExternalAgents(
  detail: OrganizationDetail,
  externalAgentsEnabled: boolean,
): boolean {
  return (
    externalAgentsEnabled &&
    detail.viewerRole === 'OWNER' &&
    detail.isPersonal !== true
  );
}
