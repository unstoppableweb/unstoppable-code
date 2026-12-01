import { headers } from 'next/headers';
import { getCurrentSessionUser } from '@/lib/session-user';
import { canEditMemorySettings } from '@/lib/teams/team-permissions';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';
import type { OrganizationRole } from '@/lib/teams/types';

export interface MemoryExplorerAccess {
  organizationId: number;
  userId: number;
  role: OrganizationRole;
}

export async function requireMemoryExplorerAccess(
  orgExternalId: string,
): Promise<MemoryExplorerAccess> {
  const request = new Request('https://memory-explorer.internal', {
    headers: await headers(),
  });
  const session = await getCurrentSessionUser(request);
  if (!session.ok) {
    throw new TeamServiceError(404, 'Memory explorer not found');
  }
  return resolveMemoryExplorerAccess(session.user.id, orgExternalId);
}

/**
 * The explorer's access rule for one explicit, already-authenticated viewer:
 * a team (not personal) org and a role that may edit memory settings. Every
 * failure is the same `TeamServiceError(404)`.
 */
export async function resolveMemoryExplorerAccess(
  userId: number,
  orgExternalId: string,
): Promise<MemoryExplorerAccess> {
  let membership;
  try {
    membership = await requireMembership(userId, orgExternalId);
  } catch (error) {
    if (error instanceof TeamServiceError) {
      throw new TeamServiceError(404, 'Memory explorer not found');
    }
    throw error;
  }

  if (membership.isPersonal || !canEditMemorySettings(membership.role)) {
    throw new TeamServiceError(404, 'Memory explorer not found');
  }

  return {
    organizationId: membership.orgId,
    userId,
    role: membership.role,
  };
}
