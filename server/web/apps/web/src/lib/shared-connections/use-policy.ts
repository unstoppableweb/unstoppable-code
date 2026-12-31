import 'server-only';
import { prisma } from '@/lib/prisma';
import {
  currentTeamMembershipWhere,
  hasEffectiveUseGrant,
} from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import { isUuid } from '@/lib/uuid';
import type { Prisma } from '../../../generated/client';

export interface SharedConnectionProject {
  readonly trackedWorkspaceId: number;
  readonly externalId: string;
  readonly name: string;
  readonly organizationId: number;
  readonly organizationExternalId: string;
}

export type SharedConnectionUseRefusal =
  | 'notFound'
  | 'notOnProject'
  | 'archived';

export type SharedConnectionUseDecision =
  | { readonly ok: true; readonly project: SharedConnectionProject }
  | {
      readonly ok: false;
      readonly reason: SharedConnectionUseRefusal;
      readonly project?: SharedConnectionProject;
    };

export async function canUseProjectSharedConnections(
  userId: number,
  projectExternalId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<SharedConnectionUseDecision> {
  if (!isUuid(projectExternalId)) return { ok: false, reason: 'notFound' };
  const row = await db.trackedWorkspace.findUnique({
    where: { externalId: projectExternalId },
    select: {
      id: true,
      externalId: true,
      name: true,
      state: true,
      visibility: true,
      ownerType: true,
      ownerOrganization: {
        select: { id: true, externalId: true, deletedAt: true },
      },
    },
  });
  const organization = row?.ownerOrganization;
  if (
    !row ||
    row.ownerType !== 'ORGANIZATION' ||
    !organization ||
    organization.deletedAt !== null ||
    row.state === 'DELETED'
  )
    return { ok: false, reason: 'notFound' };
  const membership = await db.organizationUser.findUnique({
    where: {
      organizationId_userId: { organizationId: organization.id, userId },
    },
    select: { userId: true },
  });
  if (!membership) return { ok: false, reason: 'notFound' };
  const project: SharedConnectionProject = {
    trackedWorkspaceId: row.id,
    externalId: row.externalId,
    name: row.name,
    organizationId: organization.id,
    organizationExternalId: organization.externalId,
  };
  const teamMembership = await currentTeamMembershipWhere(userId, db);
  const [direct, viaTeam] = await Promise.all([
    db.trackedWorkspaceUserGrant.count({
      where: { trackedWorkspaceId: row.id, userId },
    }),
    db.trackedWorkspaceTeamGrant.count({
      where: {
        trackedWorkspaceId: row.id,
        team: { users: { some: teamMembership } },
      },
    }),
  ]);
  if (direct > 0 || viaTeam > 0)
    return row.state === 'ACTIVE'
      ? { ok: true, project }
      : { ok: false, reason: 'archived', project };
  const visible =
    row.visibility === 'ORGANIZATION' ||
    (await hasEffectiveUseGrant(row.id, userId, db));
  if (!visible) return { ok: false, reason: 'notFound' };
  return row.state === 'ACTIVE'
    ? { ok: false, reason: 'notOnProject', project }
    : { ok: false, reason: 'archived', project };
}
