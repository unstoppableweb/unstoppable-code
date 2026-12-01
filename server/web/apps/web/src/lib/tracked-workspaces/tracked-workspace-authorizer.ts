import type { OrgProjectCapabilities } from '@canopy/protocol/org-projects';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import type { OrganizationRole } from '@/lib/teams/types';
import { isUuid } from '@/lib/uuid';

/**
 * One resolver for `(actor, definition, action)` (plan chapter 02
 * "Authorization"). Every read, command, worker, and stream re-derives
 * access from live membership and grants; nothing is cached across requests.
 *
 * - ADMINISTER: organization OWNER/ADMIN of an organization-visible
 *   definition, the creator of a member-owned project while their original
 *   membership remains live, or the Personal owner. Administration never
 *   implies USE. PRIVATE definitions derive no capability from role.
 * - USE, READ_ACTIVITY, RUN_OWN, STOP_OWN: an effective grant (direct, any
 *   team the actor currently belongs to, or the organization-wide "everyone"
 *   grant while the actor is a current member), or the Personal owner.
 * - MANAGE_CLOUD: separate organization OWNER capability (chapter 02).
 * - Archived definitions retain reads/own stop, but deny USE and RUN_OWN.
 *
 * Missing, malformed, deleted, tombstoned-organization, and inaccessible
 * definitions all answer the same 404 so an id probe learns nothing.
 */
export type TrackedWorkspaceAction =
  | 'ADMINISTER'
  | 'USE'
  | 'READ_ACTIVITY'
  | 'RUN_OWN'
  | 'STOP_OWN'
  | 'MANAGE_CLOUD';

export interface TrackedWorkspaceMembership {
  organizationId: number;
  organizationExternalId: string;
  role: OrganizationRole;
  createdAt: Date;
}

export interface AuthorizedTrackedWorkspace {
  topology?: 'SINGLE_REPO' | 'MULTI_REPO';
  revision?: number;
  privateMemory?: boolean;
  id: number;
  externalId: string;
  ownerType: 'USER' | 'ORGANIZATION';
  ownerUserId: number | null;
  ownerOrganizationId: number | null;
  state: 'ACTIVE' | 'ARCHIVED' | 'DELETED';
  kind: 'CODE' | 'COWORK';
  purpose: 'PROJECT' | 'DEFAULT_CHATS';
  source: 'MANUAL' | 'SEEDED' | 'MEMBER';
  visibility: 'ORGANIZATION' | 'PRIVATE';
  createdByUserId: number;
  createdAt: Date;
}

export type TrackedWorkspaceAccess =
  | {
      ok: true;
      workspace: AuthorizedTrackedWorkspace;
      membership: TrackedWorkspaceMembership | null;
      capabilities: OrgProjectCapabilities;
    }
  | { ok: false; status: 404 };

const NOT_FOUND: TrackedWorkspaceAccess = { ok: false, status: 404 };

export function isAdministratorRole(role: OrganizationRole): boolean {
  return role === 'OWNER' || role === 'ADMIN';
}

// Chapter 02 requires a separate audited Cloud capability; until delegated
// permissions exist, only organization OWNER qualifies, never ADMIN or Personal.
export function canManageCloud(role: OrganizationRole): boolean {
  return role === 'OWNER';
}

export function isCreatorAdministrator(
  workspace: Pick<
    AuthorizedTrackedWorkspace,
    'source' | 'purpose' | 'createdByUserId' | 'createdAt'
  >,
  actorId: number,
  membershipCreatedAt: Date,
): boolean {
  return (
    workspace.source === 'MEMBER' &&
    workspace.purpose === 'PROJECT' &&
    workspace.createdByUserId === actorId &&
    membershipCreatedAt < workspace.createdAt
  );
}

function actionAllowed(
  action: TrackedWorkspaceAction,
  capabilities: OrgProjectCapabilities,
  effectiveUseGrant: boolean,
): boolean {
  switch (action) {
    case 'ADMINISTER':
      return capabilities.administer;
    case 'MANAGE_CLOUD':
      return capabilities.manageCloud;
    case 'USE':
    case 'RUN_OWN':
      return capabilities.use;
    case 'READ_ACTIVITY':
    case 'STOP_OWN':
      // Chapters 05/06 preserve authorized history and graceful stop on archive.
      return effectiveUseGrant;
  }
}

/** Current team rows must belong to the actor's current organization membership. */
export async function currentTeamMembershipWhere(
  userId: number,
  tx: Prisma.TransactionClient = prisma,
): Promise<Prisma.OrganizationTeamUserWhereInput> {
  // personal-org-memberships: authorization -- Current grant authorization retains every live membership.
  const memberships = await tx.organizationUser.findMany({
    where: { userId, organization: { deletedAt: null } },
    select: { organizationId: true, createdAt: true },
  });
  return {
    userId,
    OR: memberships.map(
      (membership): Prisma.OrganizationTeamUserWhereInput => ({
        // An orphaned team row from before rejoin must not revive its grant.
        createdAt: { gte: membership.createdAt },
        organizationTeam: {
          organizationId: membership.organizationId,
          organization: {
            deletedAt: null,
            // Recheck the same live membership period in the grant query.
            users: { some: { userId, createdAt: membership.createdAt } },
          },
        },
      }),
    ),
  };
}

/**
 * The organization-wide grant (CAN-3411) applies to `userId` only while they
 * are a current member of the definition's live owning organization. The
 * row stores no member list, so a joiner is covered from their first request
 * and a leaver loses it on the next one; nothing is copied or cached.
 */
export function organizationGrantWhereForMember(
  userId: number,
): Prisma.TrackedWorkspaceOrganizationGrantWhereInput {
  return {
    trackedWorkspace: {
      ownerType: 'ORGANIZATION',
      ownerOrganization: { deletedAt: null, users: { some: { userId } } },
    },
  };
}

/** Whether `userId` holds an effective use grant on `trackedWorkspaceId`. */
export async function hasEffectiveUseGrant(
  trackedWorkspaceId: number,
  userId: number,
  tx: Prisma.TransactionClient = prisma,
): Promise<boolean> {
  const teamMembership = await currentTeamMembershipWhere(userId, tx);
  const [direct, viaTeam, viaOrganization] = await Promise.all([
    tx.trackedWorkspaceUserGrant.count({
      where: { trackedWorkspaceId, userId },
    }),
    tx.trackedWorkspaceTeamGrant.count({
      where: { trackedWorkspaceId, team: { users: { some: teamMembership } } },
    }),
    tx.trackedWorkspaceOrganizationGrant.count({
      where: {
        trackedWorkspaceId,
        ...organizationGrantWhereForMember(userId),
      },
    }),
  ]);
  return direct > 0 || viaTeam > 0 || viaOrganization > 0;
}

export async function resolveTrackedWorkspaceAccess(
  actor: { id: number },
  trackedWorkspaceExternalId: string,
  action: TrackedWorkspaceAction,
  tx: Prisma.TransactionClient = prisma,
): Promise<TrackedWorkspaceAccess> {
  if (!isUuid(trackedWorkspaceExternalId)) {
    return NOT_FOUND;
  }
  const workspace = await tx.trackedWorkspace.findFirst({
    where: {
      externalId: trackedWorkspaceExternalId,
      ...(action === 'READ_ACTIVITY'
        ? {
            AND: [
              {
                OR: [
                  { state: { not: 'DELETED' as const } },
                  {
                    ownerType: 'USER' as const,
                    ownerUserId: actor.id,
                    personalCatalogRemoved: true,
                  },
                ],
              },
            ],
          }
        : { state: { not: 'DELETED' as const } }),
      OR: [
        { ownerOrganizationId: null },
        { ownerOrganization: { deletedAt: null } },
      ],
    },
    select: {
      topology: true,
      revision: true,
      privateMemory: true,
      id: true,
      externalId: true,
      ownerType: true,
      ownerUserId: true,
      ownerOrganizationId: true,
      state: true,
      kind: true,
      purpose: true,
      source: true,
      visibility: true,
      createdByUserId: true,
      createdAt: true,
      personalCatalogRemoved: true,
      ownerOrganization: { select: { externalId: true } },
    },
  });
  if (
    !workspace ||
    (workspace.state === 'DELETED' &&
      !(
        action === 'READ_ACTIVITY' &&
        workspace.ownerType === 'USER' &&
        workspace.ownerUserId === actor.id &&
        workspace.personalCatalogRemoved
      ))
  ) {
    return NOT_FOUND;
  }
  const authorized: AuthorizedTrackedWorkspace = {
    topology: workspace.topology,
    revision: workspace.revision,
    privateMemory: workspace.privateMemory,
    id: workspace.id,
    externalId: workspace.externalId,
    ownerType: workspace.ownerType,
    ownerUserId: workspace.ownerUserId,
    ownerOrganizationId: workspace.ownerOrganizationId,
    state: workspace.state,
    kind: workspace.kind,
    purpose: workspace.purpose,
    source: workspace.source,
    visibility: workspace.visibility,
    createdByUserId: workspace.createdByUserId,
    createdAt: workspace.createdAt,
  };

  if (workspace.ownerType === 'USER') {
    if (workspace.ownerUserId !== actor.id) {
      return NOT_FOUND;
    }
    const capabilities: OrgProjectCapabilities = {
      administer: workspace.state !== 'DELETED',
      use: workspace.state === 'ACTIVE',
      manageCloud: false,
    };
    return actionAllowed(action, capabilities, true)
      ? { ok: true, workspace: authorized, membership: null, capabilities }
      : NOT_FOUND;
  }

  if (
    workspace.ownerOrganizationId === null ||
    workspace.ownerOrganization === null
  ) {
    return NOT_FOUND;
  }
  const membership = await tx.organizationUser.findUnique({
    where: {
      organizationId_userId: {
        organizationId: workspace.ownerOrganizationId,
        userId: actor.id,
      },
    },
    select: { role: true, createdAt: true },
  });
  if (!membership) {
    return NOT_FOUND;
  }
  const effectiveUseGrant =
    workspace.purpose === 'DEFAULT_CHATS' ||
    (await hasEffectiveUseGrant(workspace.id, actor.id, tx));
  const creatorAdministrator = isCreatorAdministrator(
    authorized,
    actor.id,
    membership.createdAt,
  );
  const roleCapabilities = workspace.visibility === 'ORGANIZATION';
  const capabilities: OrgProjectCapabilities = {
    administer:
      creatorAdministrator ||
      (roleCapabilities && isAdministratorRole(membership.role)),
    use: workspace.state === 'ACTIVE' && effectiveUseGrant,
    manageCloud: roleCapabilities && canManageCloud(membership.role),
  };
  if (!actionAllowed(action, capabilities, effectiveUseGrant)) {
    return NOT_FOUND;
  }
  return {
    ok: true,
    workspace: authorized,
    membership: {
      organizationId: workspace.ownerOrganizationId,
      organizationExternalId: workspace.ownerOrganization.externalId,
      role: membership.role,
      createdAt: membership.createdAt,
    },
    capabilities,
  };
}
