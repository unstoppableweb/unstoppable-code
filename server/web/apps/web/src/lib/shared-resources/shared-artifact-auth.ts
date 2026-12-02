import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { isSharedArtifactPublicLinksDisabled } from '@/lib/shared-artifacts/config';

/**
 * Shared artifact authorization (CAN-8016, docs/shared-resource-authorization.md
 * and docs/shared-artifacts.md). Pure predicates over a viewer loaded fresh
 * from the database on every call and an artifact's owner columns. `list` and
 * `get` use the same predicates, so every listed item is readable by the same
 * caller. No access is `not_found`, never `permission_denied`.
 */

/** A signed-in caller's live facts; signed-out is `null`. */
export interface SharedArtifactViewer {
  readonly userId: number;
  readonly externalId: string;
  readonly name: string;
  /** `User.role === 'ADMIN'`, re-read on every call (P3). */
  readonly isPlatformAdmin: boolean;
  /** Live, non-tombstoned organization memberships. */
  readonly organizationIds: ReadonlySet<number>;
  /** Organizations where the caller is OWNER or ADMIN. */
  readonly managedOrganizationIds: ReadonlySet<number>;
  /** Personal organizations the caller owns; never an `organization` audience (P12). */
  readonly personalOrganizationIds: ReadonlySet<number>;
  /** Team memberships whose organization the caller is still in. */
  readonly teamIds: ReadonlySet<number>;
}

export type SharedArtifactOwnerType = 'USER' | 'TEAM' | 'ORGANIZATION';
export type SharedArtifactTakedownAuthority = 'PLATFORM' | 'ORGANIZATION';

/**
 * The owner columns that owner reach and the tombstone check read. Narrow so
 * a previous owner (the share emails' "already had access" check) can be
 * checked without inventing the other columns.
 */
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

/** The artifact columns authorization reads. */
export interface SharedArtifactAuthRow extends SharedArtifactOwnerRow {
  readonly createdByUserId: number | null;
  readonly isPublic: boolean;
  readonly takenDownAt: Date | null;
  readonly takedownAuthority: SharedArtifactTakedownAuthority | null;
  /** The governing organization's tombstone and public link setting. */
  readonly governingOrganization: {
    readonly deletedAt: Date | null;
    readonly config: { readonly allowPublicArtifactSharing: boolean } | null;
  } | null;
}

export interface SharedArtifactAccess {
  /** The caller may read the artifact (and its bytes). */
  readonly view: boolean;
  /** `canEdit` and every other manager permission. */
  readonly manager: boolean;
  /** The caller reaches the owner (team, organization or personal). */
  readonly reach: boolean;
  /** View rests on the public link alone. */
  readonly publicOnly: boolean;
  /** View rests on the platform administrator read alone (P3). */
  readonly platformOnly: boolean;
  readonly canTakedown: boolean;
}

/** P12: a tombstoned governing organization reaches nobody on any path. */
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

/** An Owner or Admin of the governing organization (D10: team-owned too). */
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

/**
 * The manager rule: a user-owned artifact's owner (P14 keeps owner and
 * creator equal); for a team or organization artifact, the creator while
 * they reach the owner, or an Owner/Admin of the governing organization.
 */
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

/**
 * Whether a public link is allowed now for an owner whose organization
 * setting reads `ownerAllows` (true for a personal owner): the global switch
 * and that setting must both allow it. A public create and `setPublic` both
 * ask this, so they refuse the same links (CAN-8234).
 */
export function publicLinksAllowed(ownerAllows: boolean): boolean {
  return !isSharedArtifactPublicLinksDisabled() && ownerAllows;
}

/**
 * Whether the governing organization's setting (none for personal) and the
 * global switch allow a public link now.
 */
export function isPublicSharingAllowed(row: SharedArtifactAuthRow): boolean {
  return publicLinksAllowed(
    row.governingOrganizationId === null ||
      row.governingOrganization?.config?.allowPublicArtifactSharing === true,
  );
}

/** `public.enabled && publicSharingAllowed && takedown === null`, never for a tombstone. */
export function hasEffectivePublicAccess(row: SharedArtifactAuthRow): boolean {
  return (
    row.isPublic &&
    row.takenDownAt === null &&
    !isTombstoned(row) &&
    isPublicSharingAllowed(row)
  );
}

/**
 * The authority a takedown by this caller would carry, or null when they
 * hold none. A caller who is both a platform administrator and an org admin
 * acts as PLATFORM (P2).
 */
export function takedownAuthorityFor(
  viewer: SharedArtifactViewer | null,
  row: SharedArtifactAuthRow,
): SharedArtifactTakedownAuthority | null {
  if (viewer === null || isTombstoned(row)) return null;
  if (viewer.isPlatformAdmin) return 'PLATFORM';
  return managesGoverningOrganization(viewer, row) ? 'ORGANIZATION' : null;
}

/**
 * Whether the caller may perform the takedown action that applies now: take
 * down a live artifact, or restore a taken-down one (P2: an organization
 * authority cannot restore a platform takedown).
 */
export function canTakedownNow(
  viewer: SharedArtifactViewer | null,
  row: SharedArtifactAuthRow,
): boolean {
  const authority = takedownAuthorityFor(viewer, row);
  if (authority === null) return false;
  if (row.takenDownAt === null) return true;
  return authority === 'PLATFORM' || row.takedownAuthority === 'ORGANIZATION';
}

/** The caller's access; `viewer` null is a signed-out caller. */
export function sharedArtifactAccess(
  viewer: SharedArtifactViewer | null,
  row: SharedArtifactAuthRow,
): SharedArtifactAccess {
  const manager = viewer !== null && isSharedArtifactManager(viewer, row);
  const reach = viewer !== null && canReachOwner(viewer, row);
  const platform =
    viewer !== null && viewer.isPlatformAdmin && !isTombstoned(row);
  const takenDown = row.takenDownAt !== null;
  // A taken-down artifact is visible only to managers and platform
  // administrators; everyone else, public viewers included, gets not_found.
  const viaMembership = manager || (reach && !takenDown);
  const viaPublic = hasEffectivePublicAccess(row);
  const view = viaMembership || platform || viaPublic;
  return {
    view,
    manager,
    reach,
    publicOnly: view && !viaMembership && !platform,
    platformOnly: view && !viaMembership && platform && !viaPublic,
    canTakedown: view && canTakedownNow(viewer, row),
  };
}

/** The DTO's permissions for `access` (D12: every false for a non-member). */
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

/**
 * Loads the caller fresh from the database: status, role, memberships with
 * roles and live team memberships. Never the session's cached memberships.
 * An inactive or anonymous account is `null`, as a signed-out caller is.
 */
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

/**
 * `loadSharedArtifactViewer` for many accounts in one query. An account that
 * is missing, inactive or anonymous has no entry.
 */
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
