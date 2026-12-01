import { prisma } from '@/lib/prisma';
import {
  toOrganizationTeamApiItem,
  type OrganizationTeamApiItem,
} from '@/lib/canopy-entities';
import type { Prisma } from '../../../generated/client';

export interface TeamsListQuery {
  id?: string;
  q?: string;
  limit: number;
}

export async function listTeamsForMembership(
  teamIds: number[],
  query: TeamsListQuery,
): Promise<OrganizationTeamApiItem[]> {
  if (teamIds.length === 0) return [];
  const filters: Prisma.OrganizationTeamWhereInput[] = [
    { id: { in: teamIds } },
  ];
  if (query.id) filters.push({ externalId: query.id });
  if (query.q)
    filters.push({
      OR: [
        { name: { contains: query.q, mode: 'insensitive' } },
        { organization: { name: { contains: query.q, mode: 'insensitive' } } },
      ],
    });
  const teams = await prisma.organizationTeam.findMany({
    where: { AND: filters },
    include: { organization: true, _count: { select: { users: true } } },
    orderBy: [
      { organization: { name: 'asc' } },
      { name: 'asc' },
      { externalId: 'asc' },
    ],
    take: query.limit,
  });
  // The member count is for the share panel's People with access (CAN-8242).
  return teams.map((team) => ({
    ...toOrganizationTeamApiItem(team),
    memberCount: team._count.users,
  }));
}
