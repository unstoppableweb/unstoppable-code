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
    public readonly code?: string,
    public readonly refusal?: SharedResourceRefusal,
  ) {
    super(message);
    this.name = 'SharedResourceAuthError';
  }
}

export interface PublisherRoleRefusal {
  readonly reason: 'publisher_role_required';
}

export const PUBLISHER_ROLE_REFUSAL: PublisherRoleRefusal = {
  reason: 'publisher_role_required',
};

export type SharedResourceRefusal = PublisherRoleRefusal;

export interface SharedResourceRefusalBody {
  readonly error: string;
  readonly code?: string;
  readonly reason?: SharedResourceRefusal['reason'];
}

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

  return (resource.ownerUserId ?? resource.createdByUserId) === user.id;
}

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

export interface ExistingSharedResourceOwnerRecord {
  ownerType?: SharedResourceOwnerType | null;
  ownerOrganizationTeam?: {
    organization?: { externalId?: string | null } | null;
  } | null;
  ownerOrganization?: { externalId?: string | null } | null;
}

export type ExistingSharedResourceOwnerOrg =
  | { kind: 'personal' }
  | { kind: 'organization'; orgExternalId: string }
  | { kind: 'unresolvable' };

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
      return { kind: 'unresolvable' };
  }
}

export type SharedResourceOwnerLookupClient = Pick<
  Prisma.TransactionClient,
  'organizationTeam' | 'organization'
>;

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

export function sharedByUserIdForCreate(
  owner: Pick<SharedResourceOwnerRecord, 'ownerType'>,
  actorUserId: number,
): number | null {
  return owner.ownerType === 'ORGANIZATION' || owner.ownerType === 'TEAM'
    ? actorUserId
    : null;
}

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
