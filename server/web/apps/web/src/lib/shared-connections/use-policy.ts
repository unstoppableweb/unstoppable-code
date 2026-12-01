import 'server-only';
import { prisma } from '@/lib/prisma';
import {
  currentTeamMembershipWhere,
  hasEffectiveUseGrant,
} from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import { isUuid } from '@/lib/uuid';
import type { Prisma } from '../../../generated/client';

// ---------------------------------------------------------------------------
// Who may use an organization project's shared connections (CAN-6247; spec
// FR-4.1). The one seam for that rule: the claim operation and the proxy both
// ask it, on every claim and every call, so a change takes effect on the
// person's next action. "Project config sharing" (P-CAN-856) plans project
// roles and a rework of grants; it replaces this function and nothing else.
//
// Today's rule: an active project an organization owns, a current member of
// that organization, and a grant that names the person or one of their teams.
// Seeing the project is not enough (projects are organization-visible by
// default), and neither is the organization-wide "everyone" grant: someone
// must have added the person, which is what keeps a contractor on one project
// away from every other project's tools. Administering the project does not
// count either; an admin adds themselves like anyone else.
//
// A refusal names the project only to someone who can see it: a private
// project the person holds no grant on reads as not found, archived or not,
// so its name and state never leak through this path.
// ---------------------------------------------------------------------------

export interface SharedConnectionProject {
  readonly trackedWorkspaceId: number;
  readonly externalId: string;
  readonly name: string;
  readonly organizationId: number;
  readonly organizationExternalId: string;
}

export type SharedConnectionUseRefusal =
  /** No such organization project, or one the person cannot see. */
  'notFound' | 'notOnProject' | 'archived';

export type SharedConnectionUseDecision =
  | { readonly ok: true; readonly project: SharedConnectionProject }
  | {
      readonly ok: false;
      readonly reason: SharedConnectionUseRefusal;
      /** Set when the person may know the project exists. */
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
  // Not added: refused either way. Whether the refusal may name the project
  // is a visibility question, where the "everyone" grant does count.
  const visible =
    row.visibility === 'ORGANIZATION' ||
    (await hasEffectiveUseGrant(row.id, userId, db));
  if (!visible) return { ok: false, reason: 'notFound' };
  return row.state === 'ACTIVE'
    ? { ok: false, reason: 'notOnProject', project }
    : { ok: false, reason: 'archived', project };
}
