import { getWorkspaceContextService } from '../lib/workspace-context-service';
import type { MemberOrganizations } from '@canopy/core-runtime/node/catalog/skill-suggestions/owners';

export {
  defaultCoworkWorkspaceIdFor,
  isOwnerAvailable,
  type MemberOrganizations,
} from '@canopy/core-runtime/node/catalog/skill-suggestions/owners';

export function memberOrganizationsNow(): MemberOrganizations {
  const organizations = getWorkspaceContextService().getState().organizations;
  return new Map(organizations.map((entry) => [entry.id, entry.name]));
}

export async function readMemberOrganizations(): Promise<MemberOrganizations> {
  const service = getWorkspaceContextService();
  await service.initialize();
  await service.whenIdle();
  return memberOrganizationsNow();
}
