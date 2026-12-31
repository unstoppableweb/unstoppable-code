import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { isSharedArtifactPublicLinksDisabled } from '@/lib/shared-artifacts/config';

export interface SharedArtifactViewer {
  readonly userId: number;
  readonly externalId: string;
  readonly name: string;
  readonly isPlatformAdmin: boolean;
  readonly organizationIds: ReadonlySet<number>;
  readonly managedOrganizationIds: ReadonlySet<number>;
  readonly personalOrganizationIds: ReadonlySet<number>;
  readonly teamIds: ReadonlySet<number>;
}

export type SharedArtifactOwnerType = 'USER' | 'TEAM' | 'ORGANIZATION';
export type SharedArtifactTakedownAuthority = 'PLATFORM' | 'ORGANIZATION';

export interface SharedArtifactOwnerRow {
  readonly ownerType: SharedArtifactOwnerType;
  readonly ownerUserId: number | null;
  readonly ownerOrganizationTeamId: number | null;
  readonly ownerOrganizationId: number | null;
  readonly governingOrganizationId: number | null;
  readonly governingOrganization: {
    readonly deletedAt: Date | null;
  } | null;
}

export interface SharedArtifactAuthRow extends SharedArtifactOwnerRow {
  readonly createdByUserId: number | null;
  readonly isPublic: boolean;
  readonly takenDownAt: Date | null;
  readonly takedownAuthority: SharedArtifactTakedownAuthority | null;
  readonly governingOrganization: {
    readonly deletedAt: Date | null;
    readonly config: { readonly allowPublicArtifactSharing: boolean } | null;
  } | null;
}

export interface SharedArtifactAccessRow extends SharedArtifactAuthRow {
  readonly peopleGrants: readonly {
    readonly recipientUserId: number;
    readonly acceptedAt: Date | null;
  }[];
}

export interface SharedArtifactAccess {
  readonly view: boolean;
  readonly manager: boolean;
  readonly reach: boolean;
  readonly granted: boolean;
  readonly publicOnly: boolean;
  readonly platformOnly: boolean;
  readonly canTakedown: boolean;
}

export function isTombstoned(row: SharedArtifactOwnerRow): boolean {
  return (
    row.governingOrganizationId !== null &&
    (row.governingOrganization === null ||
      row.governingOrganization.deletedAt !== null)
  );
}

export function canReachOwner(
  viewer: SharedArtifactViewer,
  row: SharedArtifactOwnerRow,
): boolean {
  if (isTombstoned(row)) return false;
  switch (row.ownerType) {
    case 'USER':
      return row.ownerUserId === viewer.userId;
    case 'TEAM':
      return (
        row.ownerOrganizationTeamId !== null &&
        row.governingOrganizationId !== null &&
        viewer.teamIds.has(row.ownerOrganizationTeamId) &&
        viewer.organizationIds.has(row.governingOrganizationId)
      );
    case 'ORGANIZATION':
      return (
        row.ownerOrganizationId !== null &&
        viewer.organizationIds.has(row.ownerOrganizationId)
      );
  }
}

export function managesGoverningOrganization(
  viewer: SharedArtifactViewer,
  row: SharedArtifactAuthRow,
): boolean {
  return (
    !isTombstoned(row) &&
    row.governingOrganizationId !== null &&
    viewer.managedOrganizationIds.has(row.governingOrganizationId)
  );
}

export function isSharedArtifactManager(
  viewer: SharedArtifactViewer,
  row: SharedArtifactAuthRow,
): boolean {
  if (isTombstoned(row)) return false;
  if (row.ownerType === 'USER') return row.ownerUserId === viewer.userId;
  return (
    (row.createdByUserId === viewer.userId && canReachOwner(viewer, row)) ||
    managesGoverningOrganization(viewer, row)
  );
}

export function publicLinksAllowed(ownerAllows: boolean): boolean {
  return !isSharedArtifactPublicLinksDisabled() && ownerAllows;
}

export function isPublicSharingAllowed(row: SharedArtifactAuthRow): boolean {
  return publicLinksAllowed(
    row.governingOrganizationId === null ||
      row.governingOrganization?.config?.allowPublicArtifactSharing === true,
  );
}

export function hasEffectivePublicAccess(row: SharedArtifactAuthRow): boolean {
  return (
    row.isPublic &&
    row.takenDownAt === null &&
    !isTombstoned(row) &&
    isPublicSharingAllowed(row)
  );
}

export function takedownAuthorityFor(
  viewer: SharedArtifactViewer | null,
  row: SharedArtifactAuthRow,
): SharedArtifactTakedownAuthority | null {
  if (viewer === null || isTombstoned(row)) return null;
  if (viewer.isPlatformAdmin) return 'PLATFORM';
  return managesGoverningOrganization(viewer, row) ? 'ORGANIZATION' : null;
}

export function canTakedownNow(
  viewer: SharedArtifactViewer | null,
  row: SharedArtifactAuthRow,
): boolean {
  const authority = takedownAuthorityFor(viewer, row);
  if (authority === null) return false;
  if (row.takenDownAt === null) return true;
  return authority === 'PLATFORM' || row.takedownAuthority === 'ORGANIZATION';
}

export function allowsOutsidePeople(row: SharedArtifactAuthRow): boolean {
  return (
    row.governingOrganizationId === null ||
    row.governingOrganization?.config?.allowPublicArtifactSharing === true
  );
}

export function holdsStandingGrant(
  viewer: SharedArtifactViewer,
  row: SharedArtifactAccessRow,
): boolean {
  if (isTombstoned(row)) return false;
  if (!row.peopleGrants.some((g) => g.recipientUserId === viewer.userId))
    return false;
  return (
    allowsOutsidePeople(row) ||
    (row.governingOrganizationId !== null &&
      viewer.organizationIds.has(row.governingOrganizationId))
  );
}

export function sharedArtifactAccess(
  viewer: SharedArtifactViewer | null,
  row: SharedArtifactAccessRow,
): SharedArtifactAccess {
  const manager = viewer !== null && isSharedArtifactManager(viewer, row);
  const reach = viewer !== null && canReachOwner(viewer, row);
  const granted = viewer !== null && holdsStandingGrant(viewer, row);
  const platform =
    viewer !== null && viewer.isPlatformAdmin && !isTombstoned(row);
  const takenDown = row.takenDownAt !== null;
  const viaMembership = manager || ((reach || granted) && !takenDown);
  const viaPublic = hasEffectivePublicAccess(row);
  const view = viaMembership || platform || viaPublic;
  return {
    view,
    manager,
    reach,
    granted,
    publicOnly: view && !viaMembership && !platform,
    platformOnly: view && !viaMembership && platform && !viaPublic,
    canTakedown: view && canTakedownNow(viewer, row),
  };
}

export function sharedArtifactPermissions(access: SharedArtifactAccess) {
  return {
    canEdit: access.manager,
    canChangeAudience: access.manager,
    canSetPublic: access.manager,
    canUnshare: access.manager,
    canViewAnalytics: access.manager,
    canTakedown: access.canTakedown,
  };
}

type ViewerClient = Pick<Prisma.TransactionClient, 'user'>;

const VIEWER_SELECT = {
  id: true,
  externalId: true,
  name: true,
  role: true,
  status: true,
  isAnonymous: true,
  // personal-org-memberships: authorization -- P12 refuses a Personal organization as an audience, so the loader must know which memberships are Personal.
  organizationUsers: {
    select: {
      organizationId: true,
      role: true,
      organization: {
        select: { deletedAt: true, personalOwnerUserId: true },
      },
    },
  },
  organizationTeamUsers: {
    select: {
      organizationTeamId: true,
      organizationTeam: { select: { organizationId: true } },
    },
  },
} satisfies Prisma.UserSelect;

type ViewerUser = Prisma.UserGetPayload<{ select: typeof VIEWER_SELECT }>;

export async function loadSharedArtifactViewer(
  userId: number,
  client: ViewerClient = prisma,
): Promise<SharedArtifactViewer | null> {
  const user = await client.user.findUnique({
    where: { id: userId },
    select: VIEWER_SELECT,
  });
  return user === null ? null : toViewer(user);
}

export async function loadSharedArtifactViewers(
  userIds: readonly number[],
  client: ViewerClient = prisma,
): Promise<ReadonlyMap<number, SharedArtifactViewer>> {
  if (userIds.length === 0) return new Map();
  const users = await client.user.findMany({
    where: { id: { in: [...new Set(userIds)] } },
    select: VIEWER_SELECT,
  });
  const viewers = new Map<number, SharedArtifactViewer>();
  for (const user of users) {
    const viewer = toViewer(user);
    if (viewer !== null) viewers.set(viewer.userId, viewer);
  }
  return viewers;
}

function toViewer(user: ViewerUser): SharedArtifactViewer | null {
  if (user.status !== 'ACTIVE' || user.isAnonymous) return null;
  const live = user.organizationUsers.filter(
    ({ organization }) => organization.deletedAt === null,
  );
  const organizationIds = new Set(live.map((m) => m.organizationId));
  return {
    userId: user.id,
    externalId: user.externalId,
    name: user.name,
    isPlatformAdmin: user.role === 'ADMIN',
    organizationIds,
    managedOrganizationIds: new Set(
      live
        .filter(({ role }) => role === 'OWNER' || role === 'ADMIN')
        .map((m) => m.organizationId),
    ),
    personalOrganizationIds: new Set(
      live
        .filter(
          ({ organization }) => organization.personalOwnerUserId === user.id,
        )
        .map((m) => m.organizationId),
    ),
    teamIds: new Set(
      user.organizationTeamUsers
        .filter(({ organizationTeam }) =>
          organizationIds.has(organizationTeam.organizationId),
        )
        .map((m) => m.organizationTeamId),
    ),
  };
}
