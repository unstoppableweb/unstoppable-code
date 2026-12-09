import {
  canManageOrganizationOwnedResource,
  canPublishSharedResource,
  hasAdminResourceAccess,
  isEffectiveOrganizationTeamUser,
  isOrganizationMember,
  type CurrentCanopyApiUser,
  type ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';
import type { Prisma } from '../../../generated/client';

export type SharedResourceShareScope = 'private' | 'team' | 'organization';
export type SharedResourceOwnerType = 'USER' | 'TEAM' | 'ORGANIZATION';

export interface SharedResourceOwnerData {
  ownerType: SharedResourceOwnerType;
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
}

export interface SharedResourceOwnerResolution {
  ownerData: SharedResourceOwnerData;
  /** Internal organization id governing this owner (including team owners). */
  targetOrganizationId: number | null;
}

export interface SharedResourceOwnerRecord {
  ownerType?: SharedResourceOwnerType;
  ownerUserId?: number | null;
  ownerOrganizationTeamId?: number | null;
  ownerOrganizationId?: number | null;
  createdByUserId?: number;
  ownerOrganizationTeam?: { organizationId?: number | null } | null;
}

export class SharedResourceAuthError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /**
     * Optional machine-readable code for clients that must branch on WHY the
     * refusal happened rather than retry it.
     */
    public readonly code?: string,
    /** Why the write was refused, when share clients can explain it. */
    public readonly refusal?: SharedResourceRefusal,
  ) {
    super(message);
    this.name = 'SharedResourceAuthError';
  }
}

/**
 * Additive refusal metadata for a scoped publish refused because the account's
 * role can view shared resources but not publish them.
 */
export interface PublisherRoleRefusal {
  readonly reason: 'publisher_role_required';
}

export const PUBLISHER_ROLE_REFUSAL: PublisherRoleRefusal = {
  reason: 'publisher_role_required',
};

/** Machine-readable cause of a refused shared-resource write. */
export type SharedResourceRefusal = PublisherRoleRefusal;

/** JSON body a shared-resource route returns for a refused write. */
export interface SharedResourceRefusalBody {
  readonly error: string;
  readonly code?: string;
  readonly reason?: SharedResourceRefusal['reason'];
}

/** Build the refusal body, carrying refusal metadata when the refusal has it. */
export function sharedResourceRefusalBody(
  message: string,
  code?: string,
  refusal?: SharedResourceRefusal,
): SharedResourceRefusalBody {
  return {
    error: message,
    ...(code !== undefined ? { code } : {}),
    ...(refusal ?? {}),
  };
}

/** Serialize a {@link SharedResourceAuthError} as its route response. */
export function sharedResourceAuthErrorResponse(
  error: SharedResourceAuthError,
): Response {
  return Response.json(
    sharedResourceRefusalBody(error.message, error.code, error.refusal),
    { status: error.status },
  );
}

export function canReadSharedResource(
  user: CurrentCanopyApiUser,
  resource: SharedResourceOwnerRecord,
  accessMode: ResourceAccessMode = 'standard',
): boolean {
  if (hasAdminResourceAccess(user, accessMode)) {
    return true;
  }

  switch (resource.ownerType ?? 'USER') {
    case 'USER':
      return (resource.ownerUserId ?? resource.createdByUserId) === user.id;
    case 'TEAM':
      return (
        resource.ownerOrganizationTeamId != null &&
        user.organizationTeamIds.includes(resource.ownerOrganizationTeamId)
      );
    case 'ORGANIZATION':
      return (
        resource.ownerOrganizationId != null &&
        user.organizationIds.includes(resource.ownerOrganizationId)
      );
  }
}

export function canMutateSharedResource(
  user: CurrentCanopyApiUser,
  resource: SharedResourceOwnerRecord,
  accessMode: ResourceAccessMode = 'standard',
): boolean {
  if (hasAdminResourceAccess(user, accessMode)) {
    return true;
  }

  // Team- and organization-scoped resources are readable by members, but
  // mutation stays creator-only unless product policy explicitly broadens it.
  return (resource.ownerUserId ?? resource.createdByUserId) === user.id;
}

/** Edit/delete policy for skills, agents, automations and collections only. */
export function canManageSharedResource(
  user: CurrentCanopyApiUser,
  resource: SharedResourceOwnerRecord,
  accessMode: ResourceAccessMode = 'standard',
): boolean {
  return (
    canMutateSharedResource(user, resource, accessMode) ||
    canManageOrganizationOwnedResource(user, resource)
  );
}

/**
 * Whether `user` may author / reply to / resolve comments on a shared resource
 * (CAN-393). Commenting is deliberately broader than mutation: any principal
 * who can *read* a team- or organization-scoped resource may comment on it,
 * without gaining the ability to mutate the underlying resource content (which
 * stays creator-only via `canMutateSharedResource`).
 */
export function canCommentOnSharedResource(
  user: CurrentCanopyApiUser,
  resource: SharedResourceOwnerRecord,
  accessMode: ResourceAccessMode = 'standard',
): boolean {
  return canReadSharedResource(user, resource, accessMode);
}

function buildCustomSkillVisibilityOr(
  user: CurrentCanopyApiUser,
): Prisma.CustomSkillWhereInput[] {
  return [
    { ownerType: 'USER', ownerUserId: user.id },
    {
      ownerType: 'TEAM',
      ownerOrganizationTeamId: { in: user.organizationTeamIds },
    },
    {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: { in: user.organizationIds },
    },
  ];
}

export function buildCustomSkillVisibilityWhere(
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): Prisma.CustomSkillWhereInput | undefined {
  if (hasAdminResourceAccess(user, accessMode)) {
    return undefined;
  }

  return { OR: buildCustomSkillVisibilityOr(user) };
}

/**
 * Custom-skill visibility for a cloud workspace's chats (CAN-3458): the
 * caller's own skills plus ONLY the workspace owner's organization and its
 * teams — never the union of every organization the caller belongs to.
 *
 * `ownerOrganizationId` null (Personal) yields personal skills only. An owner
 * the caller is no longer a member of (lapsed membership) fails closed to
 * personal skills too; there is no fallback to other organizations. No admin
 * short-circuit: a chat's capability lane is a product boundary, not an
 * administrative read.
 */
export function buildCloudWorkspaceCustomSkillVisibilityWhere(
  user: CurrentCanopyApiUser,
  ownerOrganizationId: number | null,
  workspaceOwnerUserId: number | null = null,
): Prisma.CustomSkillWhereInput {
  if (ownerOrganizationId === null && workspaceOwnerUserId === user.id) {
    ownerOrganizationId = user.personalOrganizationId ?? null;
  }
  const lanes: Prisma.CustomSkillWhereInput[] = [
    { ownerType: 'USER', ownerUserId: user.id },
  ];
  if (
    ownerOrganizationId !== null &&
    isOrganizationMember(user, ownerOrganizationId)
  ) {
    lanes.push(
      {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId,
      },
      {
        ownerType: 'TEAM',
        ownerOrganizationTeamId: { in: user.organizationTeamIds },
        ownerOrganizationTeam: { organizationId: ownerOrganizationId },
      },
    );
  }
  return { OR: lanes };
}

function buildCustomAgentVisibilityOr(
  user: CurrentCanopyApiUser,
): Prisma.CustomAgentWhereInput[] {
  return [
    { ownerType: 'USER', ownerUserId: user.id },
    {
      ownerType: 'TEAM',
      ownerOrganizationTeamId: { in: user.organizationTeamIds },
    },
    {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: { in: user.organizationIds },
    },
  ];
}

export function buildCustomAgentVisibilityWhere(
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): Prisma.CustomAgentWhereInput | undefined {
  if (hasAdminResourceAccess(user, accessMode)) {
    return undefined;
  }

  return { OR: buildCustomAgentVisibilityOr(user) };
}

export function buildCustomBotVisibilityWhere(
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): Prisma.CustomBotWhereInput | undefined {
  if (hasAdminResourceAccess(user, accessMode)) {
    return undefined;
  }

  return {
    OR: [
      { ownerType: 'USER', ownerUserId: user.id },
      {
        ownerType: 'TEAM',
        ownerOrganizationTeamId: { in: user.organizationTeamIds },
      },
      {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: { in: user.organizationIds },
      },
    ],
  };
}

/**
 * The caller with its team and organization memberships read now, through
 * `client` (a write's transaction, after its row lock), instead of the
 * snapshot its request authenticated with. A write decides authorization
 * with this, so a membership removed mid-request no longer grants it. A
 * user row that is gone keeps no memberships.
 */
export async function withCurrentMemberships(
  user: CurrentCanopyApiUser,
  client: Pick<Prisma.TransactionClient, 'user'> = prisma,
): Promise<CurrentCanopyApiUser> {
  const row = await client.user.findUnique({
    where: { id: user.id },
    select: {
      id: true,
      // personal-org-memberships: authorization -- the same memberships the API key loader projects, read again at the write.
      organizationUsers: {
        orderBy: { organizationId: 'asc' },
        include: {
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      },
      organizationTeamUsers: {
        include: {
          organizationTeam: {
            select: { organizationId: true, externalId: true },
          },
        },
      },
    },
  });
  const current = projectUserOrganizationContext(row ?? { id: user.id });
  return {
    ...user,
    organizationIds: current.organizationIds,
    organizationManagementIds: current.organizationManagementIds,
    organizationExternalIds: current.organizationExternalIds,
    organizationTeamIds: current.organizationTeamIds,
    organizationTeamExternalIds: current.organizationTeamExternalIds,
  };
}

function buildAutomationVisibilityOr(
  user: CurrentCanopyApiUser,
): Prisma.AutomationWhereInput[] {
  return [
    { ownerType: 'USER', ownerUserId: user.id },
    {
      ownerType: 'TEAM',
      ownerOrganizationTeamId: { in: user.organizationTeamIds },
    },
    {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: { in: user.organizationIds },
    },
  ];
}

export function buildAutomationVisibilityWhere(
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): Prisma.AutomationWhereInput | undefined {
  if (hasAdminResourceAccess(user, accessMode)) {
    return undefined;
  }

  return { OR: buildAutomationVisibilityOr(user) };
}

function buildSkillCollectionVisibilityOr(
  user: CurrentCanopyApiUser,
): Prisma.SkillCollectionWhereInput[] {
  return [
    { ownerType: 'USER', ownerUserId: user.id },
    {
      ownerType: 'TEAM',
      ownerOrganizationTeamId: { in: user.organizationTeamIds },
    },
    {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: { in: user.organizationIds },
    },
  ];
}

export function buildSkillCollectionVisibilityWhere(
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode = 'standard',
): Prisma.SkillCollectionWhereInput | undefined {
  if (hasAdminResourceAccess(user, accessMode)) {
    return undefined;
  }

  return { OR: buildSkillCollectionVisibilityOr(user) };
}

/**
 * Collections a cloud workspace may resolve (CAN-3458): the same owner lanes
 * as {@link buildCloudWorkspaceCustomSkillVisibilityWhere}. Personal, or an
 * organization the caller has since left, fails closed to the caller's own.
 */
export function buildCloudWorkspaceSkillCollectionVisibilityWhere(
  user: CurrentCanopyApiUser,
  ownerOrganizationId: number | null,
  workspaceOwnerUserId: number | null = null,
): Prisma.SkillCollectionWhereInput {
  if (ownerOrganizationId === null && workspaceOwnerUserId === user.id) {
    ownerOrganizationId = user.personalOrganizationId ?? null;
  }
  const lanes: Prisma.SkillCollectionWhereInput[] = [
    { ownerType: 'USER', ownerUserId: user.id },
  ];
  if (
    ownerOrganizationId !== null &&
    isOrganizationMember(user, ownerOrganizationId)
  ) {
    lanes.push(
      {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId,
      },
      {
        ownerType: 'TEAM',
        ownerOrganizationTeamId: { in: user.organizationTeamIds },
        ownerOrganizationTeam: { organizationId: ownerOrganizationId },
      },
    );
  }
  return { OR: lanes };
}

/**
 * The owner columns plus the joined organization rows needed to resolve the
 * organization behind a record's EXISTING owner.
 *
 * Every `*_INCLUDE` used by the update paths (plans, pipelines, skills,
 * collections, agents) already loads both relations for the owner byline, so
 * satisfying this shape costs no extra query and no extra join.
 */
export interface ExistingSharedResourceOwnerRecord {
  ownerType?: SharedResourceOwnerType | null;
  ownerOrganizationTeam?: {
    organization?: { externalId?: string | null } | null;
  } | null;
  ownerOrganization?: { externalId?: string | null } | null;
}

export type ExistingSharedResourceOwnerOrg =
  /** USER-owned. */
  | { kind: 'personal' }
  | { kind: 'organization'; orgExternalId: string }
  /**
   * Org- or team-owned, but the backing org row is missing. Both owner FKs are
   * `onDelete: Cascade`, so the record dies with the org and this state is
   * corrupt rather than reachable.
   */
  | { kind: 'unresolvable' };

/**
 * External id of the organization that BACKS an existing record's owner.
 *
 * Each service fails closed with its OWN uniform not-found error, which this
 * module cannot construct, so callers map the result. Callers must treat
 * `unresolvable` as a hard failure: a corrupt owner row fails closed with the
 * caller's uniform not-found error.
 */
export function existingSharedResourceOwnerOrg(
  resource: ExistingSharedResourceOwnerRecord,
): ExistingSharedResourceOwnerOrg {
  switch (resource.ownerType ?? 'USER') {
    case 'USER':
      return { kind: 'personal' };
    case 'TEAM': {
      const orgExternalId =
        resource.ownerOrganizationTeam?.organization?.externalId;
      return orgExternalId
        ? { kind: 'organization', orgExternalId }
        : { kind: 'unresolvable' };
    }
    case 'ORGANIZATION': {
      const orgExternalId = resource.ownerOrganization?.externalId;
      return orgExternalId
        ? { kind: 'organization', orgExternalId }
        : { kind: 'unresolvable' };
    }
    default:
      // Exhaustiveness guard. Without it a future `SharedResourceOwnerType`
      // member falls through to `undefined`, and the caller's `ownerOrg.kind`
      // access throws a TypeError -> 500 instead of the fail-closed 404 this
      // module documents. Treating an unrecognized owner type as unresolvable
      // keeps "fail CLOSED on a row we cannot classify" true across enum
      // changes rather than only for the three members that exist today.
      return { kind: 'unresolvable' };
  }
}

/** The reads an owner resolution makes: the root client or a transaction. */
export type SharedResourceOwnerLookupClient = Pick<
  Prisma.TransactionClient,
  'organizationTeam' | 'organization'
>;

/**
 * Reads the Team or Organization through `client`: a write that resolves its
 * owner inside a transaction passes that transaction, so the lookup sees the
 * same snapshot as its writes and memberships.
 */
export async function resolveSharedResourceOwnerWithOrganizationForCreate(
  user: CurrentCanopyApiUser,
  body: {
    shareScope: SharedResourceShareScope;
    teamId?: string;
    organizationId?: string;
  },
  accessMode: ResourceAccessMode = 'standard',
  client: SharedResourceOwnerLookupClient = prisma,
): Promise<SharedResourceOwnerResolution> {
  switch (body.shareScope) {
    case 'private':
      return {
        ownerData: {
          ownerType: 'USER',
          ownerUserId: user.id,
          ownerOrganizationTeamId: null,
          ownerOrganizationId: null,
        },
        targetOrganizationId: null,
      };
    case 'team': {
      if (!canPublishSharedResource(user)) {
        throw new SharedResourceAuthError(
          403,
          'You do not have permission to publish shared resources',
          undefined,
          PUBLISHER_ROLE_REFUSAL,
        );
      }

      if (!body.teamId) {
        throw new SharedResourceAuthError(
          400,
          'teamId is required when shareScope is "team"',
        );
      }

      // `organization: { deletedAt: null }` closes the same platform-admin path
      // the `organization` branch below guards: admins pass the membership
      // check via `hasAdminResourceAccess`, and a tombstone deliberately
      // RETAINS `organization_teams` rows as inert anchors, so without this an
      // admin could still publish into a team of a deleted org (CAN-2220).
      const team = await client.organizationTeam.findFirst({
        where: {
          externalId: body.teamId,
          organization: { deletedAt: null },
        },
        select: {
          id: true,
          organizationId: true,
        },
      });

      if (!team) {
        throw new SharedResourceAuthError(400, 'Organization team not found');
      }

      if (
        !hasAdminResourceAccess(user, accessMode) &&
        !isEffectiveOrganizationTeamUser(user, team)
      ) {
        throw new SharedResourceAuthError(
          400,
          'You do not have permission to share with this team',
        );
      }

      return {
        ownerData: {
          ownerType: 'TEAM',
          ownerUserId: null,
          ownerOrganizationTeamId: team.id,
          ownerOrganizationId: null,
        },
        targetOrganizationId: team.organizationId,
      };
    }
    case 'organization': {
      if (!canPublishSharedResource(user)) {
        throw new SharedResourceAuthError(
          403,
          'You do not have permission to publish shared resources',
          undefined,
          PUBLISHER_ROLE_REFUSAL,
        );
      }

      if (!body.organizationId) {
        throw new SharedResourceAuthError(
          400,
          'organizationId is required when shareScope is "organization"',
        );
      }

      // `deletedAt: null` closes the platform-admin path: admins pass the check
      // below via `hasAdminResourceAccess` rather than membership, so the
      // membership purge that tombstones an org does not stop them from
      // publishing into it (CAN-2220).
      const organization = await client.organization.findFirst({
        where: { externalId: body.organizationId, deletedAt: null },
        select: { id: true },
      });

      if (!organization) {
        throw new SharedResourceAuthError(400, 'Organization not found');
      }

      if (
        !hasAdminResourceAccess(user, accessMode) &&
        !isOrganizationMember(user, organization.id)
      ) {
        throw new SharedResourceAuthError(
          400,
          'You do not have permission to share with this organization',
        );
      }

      return {
        ownerData: {
          ownerType: 'ORGANIZATION',
          ownerUserId: null,
          ownerOrganizationTeamId: null,
          ownerOrganizationId: organization.id,
        },
        targetOrganizationId: organization.id,
      };
    }
  }
}

export async function resolveSharedResourceOwnerForCreate(
  user: CurrentCanopyApiUser,
  body: {
    shareScope: SharedResourceShareScope;
    teamId?: string;
    organizationId?: string;
  },
  accessMode: ResourceAccessMode = 'standard',
  client: SharedResourceOwnerLookupClient = prisma,
): Promise<SharedResourceOwnerData> {
  return (
    await resolveSharedResourceOwnerWithOrganizationForCreate(
      user,
      body,
      accessMode,
      client,
    )
  ).ownerData;
}

export function sharedResourceVisibilityAtLeastAsBroad(
  collectionOwner: SharedResourceOwnerRecord,
  skillOwner: SharedResourceOwnerRecord,
): boolean {
  const collectionType = collectionOwner.ownerType ?? 'USER';
  const skillType = skillOwner.ownerType ?? 'USER';

  if (collectionType === 'USER') {
    return true;
  }

  if (collectionType === 'TEAM') {
    if (skillType === 'TEAM') {
      return (
        collectionOwner.ownerOrganizationTeamId != null &&
        collectionOwner.ownerOrganizationTeamId ===
          skillOwner.ownerOrganizationTeamId
      );
    }
    if (skillType === 'ORGANIZATION') {
      const collectionOrganizationId =
        collectionOwner.ownerOrganizationId ??
        collectionOwner.ownerOrganizationTeam?.organizationId;
      return (
        collectionOrganizationId != null &&
        collectionOrganizationId === skillOwner.ownerOrganizationId
      );
    }
    return false;
  }

  return (
    skillType === 'ORGANIZATION' &&
    collectionOwner.ownerOrganizationId != null &&
    collectionOwner.ownerOrganizationId === skillOwner.ownerOrganizationId
  );
}

/**
 * Sharer user ID to persist atomically when creating a capability item: the
 * actor when created in a team or organization audience, null when personal.
 */
export function sharedByUserIdForCreate(
  owner: Pick<SharedResourceOwnerRecord, 'ownerType'>,
  actorUserId: number,
): number | null {
  return owner.ownerType === 'ORGANIZATION' || owner.ownerType === 'TEAM'
    ? actorUserId
    : null;
}

/**
 * Atomic `sharedByUserId` patch for an update: records the actor whenever
 * ownership changes into a team or organization audience, clears it on return
 * to personal ownership, and leaves it untouched when ownership is unchanged.
 */
export function sharedByUserIdUpdate(
  previous: Pick<
    SharedResourceOwnerRecord,
    | 'ownerType'
    | 'ownerUserId'
    | 'ownerOrganizationTeamId'
    | 'ownerOrganizationId'
  >,
  next:
    | Pick<
        SharedResourceOwnerRecord,
        | 'ownerType'
        | 'ownerUserId'
        | 'ownerOrganizationTeamId'
        | 'ownerOrganizationId'
      >
    | undefined,
  actorUserId: number,
): { readonly sharedByUserId?: number | null } {
  if (!next || next.ownerType === undefined || next.ownerType === null)
    return {};
  const changed =
    (previous.ownerType ?? 'USER') !== next.ownerType ||
    (previous.ownerUserId ?? null) !== (next.ownerUserId ?? null) ||
    (previous.ownerOrganizationTeamId ?? null) !==
      (next.ownerOrganizationTeamId ?? null) ||
    (previous.ownerOrganizationId ?? null) !==
      (next.ownerOrganizationId ?? null);
  if (!changed) return {};
  return { sharedByUserId: sharedByUserIdForCreate(next, actorUserId) };
}
