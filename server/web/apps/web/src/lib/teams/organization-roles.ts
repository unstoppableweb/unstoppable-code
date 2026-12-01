import { visibleMembershipWhere } from './personal-organization';
import { prisma } from '@/lib/prisma';
import type { OrganizationRole } from './types';

/**
 * The caller's role per internal organization id, read from
 * `OrganizationUser` (CAN-2940). One query for every organization in a
 * response; an organization without a row (a race with removal, or a service
 * account) simply yields no role, and the wire field stays absent.
 */
export async function loadOrganizationRolesForUser(
  userId: number,
  organizationIds: readonly number[],
): Promise<Map<number, OrganizationRole>> {
  if (organizationIds.length === 0) {
    return new Map();
  }
  const memberships = await prisma.organizationUser.findMany({
    where: {
      ...visibleMembershipWhere(userId),
      organizationId: { in: [...organizationIds] },
    },
    select: { organizationId: true, role: true },
  });
  return new Map(
    memberships.map((membership) => [
      membership.organizationId,
      membership.role,
    ]),
  );
}
