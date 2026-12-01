import { LEGACY_TEAMS_ENTITLED } from '@/lib/billing/legacy-wire-constants';
import type { OrganizationRole } from '@/lib/teams/types';
import { VISIBLE_ORGANIZATION_WHERE } from '@/lib/teams/personal-organization';
import { prisma } from '@/lib/prisma';

export type VisibleOrganizationStatus = {
  organizationId: string;
  name: string;
  role: OrganizationRole;
  personal: boolean;
  teamsEntitled: boolean;
};

export type OrganizationStatusProjection = {
  user: {
    userId: string;
    name: string;
    email: string;
    personalOrganizationId: string | null;
  } | null;
  organizations: VisibleOrganizationStatus[];
};

/**
 * Loads the user's visible memberships. Every organization holds team
 * features, so `teamsEntitled` is always true (kept for tool consumers).
 */
export async function getOrganizationStatusProjection(
  userId: number,
): Promise<OrganizationStatusProjection> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { externalId: true, name: true, email: true },
  });
  if (!user) return { user: null, organizations: [] };

  const memberships = await prisma.organizationUser.findMany({
    where: {
      userId,
      OR: [
        { organization: VISIBLE_ORGANIZATION_WHERE },
        {
          organization: {
            personalOwnerUserId: userId,
            deletedAt: null,
          },
        },
      ],
    },
    select: {
      role: true,
      organization: {
        select: {
          externalId: true,
          name: true,
          personalOwnerUserId: true,
        },
      },
    },
    orderBy: [{ organization: { name: 'asc' } }, { organizationId: 'asc' }],
  });

  // Personal is visible only to its owner, and its invariant role is OWNER.
  const visibleMemberships = memberships.filter(
    (membership) =>
      membership.organization.personalOwnerUserId === null ||
      (membership.organization.personalOwnerUserId === userId &&
        membership.role === 'OWNER'),
  );
  const personalMembership = visibleMemberships.find(
    (membership) => membership.organization.personalOwnerUserId === userId,
  );

  return {
    user: {
      userId: user.externalId,
      name: user.name,
      email: user.email,
      personalOrganizationId:
        personalMembership?.organization.externalId ?? null,
    },
    organizations: visibleMemberships.map((membership) => ({
      organizationId: membership.organization.externalId,
      name: membership.organization.name,
      role: membership.role,
      personal: membership.organization.personalOwnerUserId === userId,
      teamsEntitled: LEGACY_TEAMS_ENTITLED,
    })),
  };
}
