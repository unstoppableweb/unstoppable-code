import { getWorkspaceContextService } from '../lib/workspace-context-service';
import type { MemberOrganizations } from '@canopy/core-runtime/node/catalog/skill-suggestions/owners';

// The pure owner checks moved to core-runtime (CAN-9911); main keeps the
// membership reads it pushes to core-daemon.
export {
  defaultCoworkWorkspaceIdFor,
  isOwnerAvailable,
  ownerLabelFor,
  type MemberOrganizations,
} from '@canopy/core-runtime/node/catalog/skill-suggestions/owners';

/** Current membership without waiting; may be empty before the service loads. */
export function memberOrganizationsNow(): MemberOrganizations {
  const organizations = getWorkspaceContextService().getState().organizations;
  return new Map(organizations.map((entry) => [entry.id, entry.name]));
}

/** Settled membership, for decisions that expire state. */
export async function readMemberOrganizations(): Promise<MemberOrganizations> {
  const service = getWorkspaceContextService();
  await service.initialize();
  await service.whenIdle();
  return memberOrganizationsNow();
}
