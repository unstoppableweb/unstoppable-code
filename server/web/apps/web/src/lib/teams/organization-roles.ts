import { visibleMembershipWhere } from './personal-organization';
import { prisma } from '@/lib/prisma';
import type { OrganizationRole } from './types';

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
