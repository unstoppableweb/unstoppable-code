import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type {
  OrgProjectDetail,
  OrgProjectPage,
  OrgProjectSummary,
} from '@canopy/protocol/org-projects';
import { ORG_PROJECT_LIMITS } from '@canopy/protocol/org-projects';
import { prisma } from '@/lib/prisma';
import { getSigningSecrets } from '@/lib/two-factor-session';
import type { OrganizationRole } from '@/lib/teams/types';
import { isUuid } from '@/lib/uuid';
import type { Prisma } from '../../../generated/client';
import {
  TrackedWorkspaceServiceError,
  trackedWorkspaceNotFound,
} from './errors';
import {
  canManageCloud,
  currentTeamMembershipWhere,
  isAdministratorRole,
  isCreatorAdministrator,
  organizationGrantWhereForMember,
} from './tracked-workspace-authorizer';
import {
  toOrgProjectDetail,
  toOrgProjectSummary,
  type CallerGrantView,
} from './tracked-workspace-api';

export { requireOrganizationMembership };

/**
 * Catalog reads for organization projects (CAN-2942, part 1). Every function
 * takes the acting user, re-checks live membership, and returns external ids
 * only. Mutations, instance claims, and lifecycle live in part 2.
 */

/**
 * The navigation scope a catalog read is for. Structurally identical to the
 * shared context type from `@canopy/protocol/workspace-context` (CAN-2951);
 * the routes map one onto the other so this module does not depend on that
 * package landing first.
 */
export type CatalogContext =
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string };

export interface CatalogListOptions {
  cursor?: string;
  limit?: number;
  /** Portal `clientDeviceId`; when supplied, the caller's instance on it is included. */
  deviceId?: string;
}

interface Cursor {
  v: 1;
  scope: string;
  createdAt: string;
  externalId: string;
}

function sign(encodedPayload: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(encodedPayload, 'utf8')
    .digest('base64url');
}

function principal(actorId: number, secret: string): string {
  return createHmac('sha256', secret)
    .update(`${actorId}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

function encodeCursor(cursor: Cursor, actorId: number): string {
  const secret = getSigningSecrets()[0];
  if (secret === undefined) {
    throw new TrackedWorkspaceServiceError(
      500,
      'Server is not configured to sign catalog cursors',
      'invalid_request',
    );
  }
  const encoded = Buffer.from(
    JSON.stringify({
      ...cursor,
      scope: `${cursor.scope}:${principal(actorId, secret)}`,
    }),
    'utf8',
  ).toString('base64url');
  return `${encoded}.${sign(encoded, secret)}`;
}

function decodeCursor(
  value: string | undefined,
  scope: string,
  actorId: number,
): Cursor | null {
  if (value === undefined) {
    return null;
  }
  try {
    const [encoded, signature, extra] = value.split('.');
    if (
      encoded === undefined ||
      signature === undefined ||
      extra !== undefined
    ) {
      throw new Error('Malformed cursor');
    }
    const received = Buffer.from(signature);
    const secret = getSigningSecrets().find((candidate): boolean => {
      const expected = Buffer.from(sign(encoded, candidate));
      return (
        received.length === expected.length &&
        timingSafeEqual(received, expected)
      );
    });
    if (secret === undefined) {
      throw new Error('Invalid signature');
    }
    const parsed: unknown = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    );
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'v' in parsed &&
      parsed.v === 1 &&
      'scope' in parsed &&
      parsed.scope === `${scope}:${principal(actorId, secret)}` &&
      'createdAt' in parsed &&
      typeof parsed.createdAt === 'string' &&
      new Date(parsed.createdAt).toISOString() === parsed.createdAt &&
      'externalId' in parsed &&
      typeof parsed.externalId === 'string' &&
      isUuid(parsed.externalId)
    ) {
      return {
        v: 1,
        scope,
        createdAt: parsed.createdAt,
        externalId: parsed.externalId,
      };
    }
  } catch {
    // Malformed payloads and signatures share the same response.
  }
  throw new TrackedWorkspaceServiceError(
    400,
    'Invalid catalog cursor',
    'invalid_request',
  );
}

function organizationProjectCursorScope(
  organizationExternalId: string,
  view: 'management' | 'member',
): string {
  return `org:${organizationExternalId}:${view}`;
}

function resolveLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return 100;
  }
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > ORG_PROJECT_LIMITS.catalogPageSize
  ) {
    throw new TrackedWorkspaceServiceError(
      400,
      `limit must be an integer between 1 and ${ORG_PROJECT_LIMITS.catalogPageSize}`,
      'invalid_request',
    );
  }
  return limit;
}

function cursorWhere(cursor: Cursor | null): Prisma.TrackedWorkspaceWhereInput {
  if (!cursor) {
    return {};
  }
  return {
    OR: [
      { createdAt: { gt: new Date(cursor.createdAt) } },
      {
        createdAt: new Date(cursor.createdAt),
        externalId: { gt: cursor.externalId },
      },
    ],
  };
}

const ORDER: Prisma.TrackedWorkspaceOrderByWithRelationInput[] = [
  { createdAt: 'asc' },
  { externalId: 'asc' },
];

export function pageRevision(
  page: Pick<
    OrgProjectPage<OrgProjectSummary | OrgProjectDetail>,
    'data' | 'nextCursor'
  >,
  cursor: string | undefined,
  pageSize: number,
): string {
  // Hash exactly the projected response and pagination boundary, including
  // relations whose writes do not advance the parent workspace's updatedAt.
  function stableValue(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map(stableValue);
    }
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([left], [right]): number =>
            left < right ? -1 : left > right ? 1 : 0,
          )
          .map(([key, entry]): [string, unknown] => [key, stableValue(entry)]),
      );
    }
    return value;
  }
  return createHash('sha256')
    .update(
      JSON.stringify(
        stableValue({ ...page, cursor: cursor ?? null, pageSize }),
      ),
    )
    .digest('hex');
}

async function requireOrganizationMembership(
  actor: { id: number },
  organizationExternalId: string,
  tx: Prisma.TransactionClient = prisma,
): Promise<{
  organizationId: number;
  role: OrganizationRole;
  createdAt: Date;
}> {
  if (!isUuid(organizationExternalId)) {
    throw trackedWorkspaceNotFound();
  }
  const membership = await tx.organizationUser.findFirst({
    where: {
      userId: actor.id,
      organization: {
        externalId: organizationExternalId,
        deletedAt: null,
        personalOwnerUserId: null,
      },
    },
    select: { organizationId: true, role: true, createdAt: true },
  });
  if (!membership) {
    throw trackedWorkspaceNotFound();
  }
  return membership;
}

const SUMMARY_SELECT = {
  privateMemory: true,
  externalId: true,
  name: true,
  description: true,
  kind: true,
  topology: true,
  purpose: true,
  source: true,
  visibility: true,
  createdByUserId: true,
  location: true,
  state: true,
  revision: true,
  authorizationVersion: true,
  createdAt: true,
  updatedAt: true,
  ownerType: true,
  ownerOrganization: { select: { externalId: true } },
  repositories: {
    where: { removedAt: null },
    select: {
      ordinal: true,
      provider: true,
      host: true,
      ownerLogin: true,
      repoName: true,
      providerRepoId: true,
      defaultBranch: true,
      verificationState: true,
      description: true,
      visibility: true,
      providerUpdatedAt: true,
    },
  },
} satisfies Prisma.TrackedWorkspaceSelect;

/**
 * The organization-wide grant as the caller sees it: present only while the
 * caller is a current member of the live owning organization. Detail readers
 * are administrators (always members), so their grant list is unchanged; the
 * filter keeps a projection from ever crediting the grant to a non-member.
 */
function callerOrganizationGrantSelect(actorId: number): {
  where: Prisma.TrackedWorkspaceOrganizationGrantWhereInput;
  select: { id: true };
} {
  return {
    where: organizationGrantWhereForMember(actorId),
    select: { id: true },
  };
}

const DETAIL_GRANTS_SELECT = (
  actorId: number,
  teamMembership: Prisma.OrganizationTeamUserWhereInput,
) =>
  ({
    createdBy: { select: { externalId: true, name: true } },
    userGrants: {
      select: {
        userId: true,
        defaultListed: true,
        membership: { select: { user: { select: { externalId: true } } } },
      },
    },
    teamGrants: {
      select: {
        defaultListed: true,
        team: {
          select: {
            externalId: true,
            users: { where: teamMembership, select: { userId: true } },
          },
        },
      },
    },
    organizationGrants: callerOrganizationGrantSelect(actorId),
    preferences: { where: { userId: actorId }, select: { preference: true } },
  }) satisfies Prisma.TrackedWorkspaceSelect;

type DetailClient = Prisma.TransactionClient;

function organizationMemberProjectAccessWhere(
  organizationId: number,
  actorId: number,
  teamMembership: Prisma.OrganizationTeamUserWhereInput,
): Prisma.TrackedWorkspaceWhereInput {
  return {
    ownerType: 'ORGANIZATION',
    ownerOrganizationId: organizationId,
    OR: [
      { userGrants: { some: { userId: actorId } } },
      { teamGrants: { some: { team: { users: { some: teamMembership } } } } },
      {
        organizationGrants: {
          some: organizationGrantWhereForMember(actorId),
        },
      },
    ],
  };
}

function organizationManagementProjectWhere(
  organizationId: number,
): Prisma.TrackedWorkspaceWhereInput {
  return {
    ownerType: 'ORGANIZATION',
    ownerOrganizationId: organizationId,
    state: { not: 'DELETED' },
    purpose: 'PROJECT',
    visibility: 'ORGANIZATION',
  };
}

/**
 * One definition in the administrator's detail shape. `administer` is the
 * caller's already-resolved capability; the caller's own grants and
 * preference are derived from the rows.
 */
export async function loadOrgProjectDetail(
  client: DetailClient,
  trackedWorkspaceId: number,
  actorId: number,
  administer: boolean,
  manageCloud: boolean,
): Promise<OrgProjectDetail> {
  const teamMembership = await currentTeamMembershipWhere(actorId, client);
  const row = await client.trackedWorkspace.findUniqueOrThrow({
    where: { id: trackedWorkspaceId },
    select: {
      ...SUMMARY_SELECT,
      ...DETAIL_GRANTS_SELECT(actorId, teamMembership),
    },
  });
  return toOrgProjectDetail(row, {
    directGrant:
      row.userGrants.find((grant) => grant.userId === actorId) ?? null,
    teamGrants: row.teamGrants.filter((grant) => grant.team.users.length > 0),
    organizationGrant: row.organizationGrants.length > 0,
    preference: row.preferences[0]?.preference ?? 'FOLLOW_DEFAULTS',
    administer,
    manageCloud,
    instance: null,
  });
}

/** One definition in the member's summary shape (with the device instance when given). */
export async function loadOrgProjectSummary(
  client: DetailClient,
  trackedWorkspaceId: number,
  actorId: number,
  administer: boolean,
  manageCloud: boolean,
  deviceId?: string,
): Promise<OrgProjectSummary> {
  const teamMembership = await currentTeamMembershipWhere(actorId, client);
  const row = await client.trackedWorkspace.findUniqueOrThrow({
    where: { id: trackedWorkspaceId },
    select: {
      ...SUMMARY_SELECT,
      ...callerSelect(actorId, deviceId, teamMembership),
    },
  });
  return toOrgProjectSummary(row, callerView(row, administer, manageCloud));
}

interface CallerSelection {
  userGrants: {
    where: Prisma.TrackedWorkspaceUserGrantWhereInput;
    select: { defaultListed: true };
  };
  teamGrants: {
    where: Prisma.TrackedWorkspaceTeamGrantWhereInput;
    select: { defaultListed: true };
  };
  organizationGrants: {
    where: Prisma.TrackedWorkspaceOrganizationGrantWhereInput;
    select: { id: true };
  };
  preferences: {
    where: Prisma.TrackedWorkspacePreferenceWhereInput;
    select: { preference: true };
  };
  instances: {
    where: Prisma.WorkspaceInstanceWhereInput;
    select: { externalId: true; state: true };
    orderBy: { installationGeneration: 'desc' };
    take: number;
  };
}

function callerSelect(
  actorId: number,
  deviceId: string | undefined,
  teamMembership: Prisma.OrganizationTeamUserWhereInput,
): CallerSelection {
  return {
    userGrants: {
      where: { userId: actorId },
      select: { defaultListed: true },
    },
    teamGrants: {
      where: { team: { users: { some: teamMembership } } },
      select: { defaultListed: true },
    },
    organizationGrants: callerOrganizationGrantSelect(actorId),
    preferences: {
      where: { userId: actorId },
      select: { preference: true },
    },
    instances: {
      where: {
        actorUserId: actorId,
        ...(deviceId && isUuid(deviceId) ? { deviceId } : { id: -1 }),
      },
      select: { externalId: true, state: true },
      // This branch's catalog caller has no authenticated installation generation;
      // choose the latest registration rather than an obsolete instance (chapter 05).
      orderBy: { installationGeneration: 'desc' },
      take: 1,
    },
  } satisfies Prisma.TrackedWorkspaceSelect;
}

function callerView(
  row: {
    userGrants: Array<{ defaultListed: boolean }>;
    teamGrants: Array<{ defaultListed: boolean }>;
    organizationGrants: Array<{ id: number }>;
    preferences: Array<{
      preference: 'FOLLOW_DEFAULTS' | 'ADDED' | 'DISMISSED';
    }>;
    instances: Array<{
      externalId: string;
      state: 'CLAIMED' | 'READY' | 'DETACHED' | 'ACCESS_REVOKED';
    }>;
  },
  administer: boolean,
  manageCloud: boolean,
): CallerGrantView {
  return {
    directGrant: row.userGrants[0] ?? null,
    teamGrants: row.teamGrants,
    organizationGrant: row.organizationGrants.length > 0,
    preference: row.preferences[0]?.preference ?? 'FOLLOW_DEFAULTS',
    administer,
    manageCloud,
    instance: row.instances[0] ?? null,
  };
}

/**
 * The actor's catalog for one context: their own Personal definitions, or the
 * definitions of one organization they hold an effective grant on (direct,
 * current team, or the organization-wide grant, which membership in that
 * organization, checked just above the query, satisfies).
 * Ordered by (createdAt asc, externalId asc), including timestamp ties.
 */
export async function listCatalog(
  actor: { id: number },
  context: CatalogContext,
  options: CatalogListOptions,
): Promise<OrgProjectPage<OrgProjectSummary>> {
  const limit = resolveLimit(options.limit);
  // Immutable (createdAt, externalId) keys make renames safe during paging.
  // Do not fence on catalog revision: every change would restart paging.
  const catalogScope =
    context.kind === 'personal'
      ? 'personal'
      : organizationProjectCursorScope(context.organizationId, 'member');
  const cursorScope = options.deviceId
    ? `${catalogScope}:device:${options.deviceId.toLowerCase()}`
    : catalogScope;
  const cursor = decodeCursor(options.cursor, cursorScope, actor.id);

  let teamMembership: Prisma.OrganizationTeamUserWhereInput = { OR: [] };
  let scope: Prisma.TrackedWorkspaceWhereInput;
  let administer: boolean;
  let manageCloud: boolean;
  let membershipCreatedAt: Date | null = null;
  if (context.kind === 'personal') {
    scope = { ownerType: 'USER', ownerUserId: actor.id };
    administer = true;
    manageCloud = false;
  } else {
    const membership = await requireOrganizationMembership(
      actor,
      context.organizationId,
    );
    teamMembership = await currentTeamMembershipWhere(actor.id);
    scope = organizationMemberProjectAccessWhere(
      membership.organizationId,
      actor.id,
      teamMembership,
    );
    administer = isAdministratorRole(membership.role);
    manageCloud = canManageCloud(membership.role);
    membershipCreatedAt = membership.createdAt;
  }

  const rows = await prisma.trackedWorkspace.findMany({
    where: {
      AND: [
        scope,
        { state: { not: 'DELETED' }, purpose: 'PROJECT' },
        cursorWhere(cursor),
      ],
    },
    orderBy: ORDER,
    take: limit + 1,
    select: {
      ...SUMMARY_SELECT,
      ...callerSelect(actor.id, options.deviceId, teamMembership),
    },
  });
  const page = rows.slice(0, limit);
  const last = rows.length > limit ? page[page.length - 1] : undefined;
  const projectedPage = {
    data: page.map((row) => {
      const creatorAdministrator =
        membershipCreatedAt !== null &&
        isCreatorAdministrator(row, actor.id, membershipCreatedAt);
      const roleCapabilities = row.visibility === 'ORGANIZATION';
      return toOrgProjectSummary(
        row,
        callerView(
          row,
          creatorAdministrator || (roleCapabilities && administer),
          roleCapabilities && manageCloud,
        ),
      );
    }),
    nextCursor: last
      ? encodeCursor(
          {
            v: 1,
            scope: cursorScope,
            createdAt: last.createdAt.toISOString(),
            externalId: last.externalId,
          },
          actor.id,
        )
      : null,
  };
  return {
    ...projectedPage,
    revision: pageRevision(projectedPage, options.cursor, limit),
  };
}

export interface OrganizationListOptions {
  cursor?: string;
  limit?: number;
}

/**
 * Resolves an MCP UUID cursor inside the exact organization and list view, then
 * mints the same actor-bound signed cursor used by the HTTP project catalog.
 * `null` means the project is absent or not visible in that view.
 */
export async function createOrganizationProjectCursor(
  actor: { id: number },
  organizationExternalId: string,
  view: 'management' | 'member',
  projectExternalId: string,
): Promise<string | null> {
  const membership = await requireOrganizationMembership(
    actor,
    organizationExternalId,
  );
  if (view === 'management' && !isAdministratorRole(membership.role)) {
    throw trackedWorkspaceNotFound();
  }
  if (!isUuid(projectExternalId)) return null;

  const accessScope =
    view === 'management'
      ? organizationManagementProjectWhere(membership.organizationId)
      : organizationMemberProjectAccessWhere(
          membership.organizationId,
          actor.id,
          await currentTeamMembershipWhere(actor.id),
        );
  const where: Prisma.TrackedWorkspaceWhereInput =
    view === 'management'
      ? { AND: [accessScope, { externalId: projectExternalId }] }
      : {
          AND: [
            accessScope,
            {
              externalId: projectExternalId,
              state: { not: 'DELETED' },
              purpose: 'PROJECT',
            },
          ],
        };
  const project = await prisma.trackedWorkspace.findFirst({
    where,
    select: { createdAt: true, externalId: true },
  });
  if (!project) return null;

  return encodeCursor(
    {
      v: 1,
      scope: organizationProjectCursorScope(organizationExternalId, view),
      createdAt: project.createdAt.toISOString(),
      externalId: project.externalId,
    },
    actor.id,
  );
}

/**
 * The organization view: administrators see every definition with its grants;
 * members see exactly what {@link listCatalog} would list for that organization.
 * Both views are ordered by (createdAt asc, externalId asc).
 */
export function listOrganizationProjects(
  actor: { id: number },
  organizationExternalId: string,
  view: 'management',
  options: OrganizationListOptions,
): Promise<OrgProjectPage<OrgProjectDetail>>;
export function listOrganizationProjects(
  actor: { id: number },
  organizationExternalId: string,
  view: 'member',
  options: OrganizationListOptions,
): Promise<OrgProjectPage<OrgProjectSummary>>;
export async function listOrganizationProjects(
  actor: { id: number },
  organizationExternalId: string,
  view: 'management' | 'member',
  options: OrganizationListOptions,
): Promise<
  OrgProjectPage<OrgProjectDetail> | OrgProjectPage<OrgProjectSummary>
> {
  if (view === 'member') {
    return listCatalog(
      actor,
      { kind: 'organization', organizationId: organizationExternalId },
      options,
    );
  }
  const membership = await requireOrganizationMembership(
    actor,
    organizationExternalId,
  );
  if (!isAdministratorRole(membership.role)) {
    throw trackedWorkspaceNotFound();
  }
  const limit = resolveLimit(options.limit);
  const teamMembership = await currentTeamMembershipWhere(actor.id);
  const cursorScope = organizationProjectCursorScope(
    organizationExternalId,
    'management',
  );
  const cursor = decodeCursor(options.cursor, cursorScope, actor.id);
  const rows = await prisma.trackedWorkspace.findMany({
    where: {
      AND: [
        organizationManagementProjectWhere(membership.organizationId),
        cursorWhere(cursor),
      ],
    },
    orderBy: ORDER,
    take: limit + 1,
    select: {
      ...SUMMARY_SELECT,
      createdBy: { select: { externalId: true, name: true } },
      userGrants: {
        select: {
          userId: true,
          defaultListed: true,
          membership: { select: { user: { select: { externalId: true } } } },
        },
      },
      teamGrants: {
        select: {
          defaultListed: true,
          team: {
            select: {
              externalId: true,
              users: { where: teamMembership, select: { userId: true } },
            },
          },
        },
      },
      organizationGrants: callerOrganizationGrantSelect(actor.id),
      preferences: {
        where: { userId: actor.id },
        select: { preference: true },
      },
    },
  });
  const page = rows.slice(0, limit);
  const last = rows.length > limit ? page[page.length - 1] : undefined;
  const projectedPage = {
    data: page.map((row) =>
      toOrgProjectDetail(row, {
        directGrant:
          row.userGrants.find((grant) => grant.userId === actor.id) ?? null,
        teamGrants: row.teamGrants.filter(
          (grant) => grant.team.users.length > 0,
        ),
        organizationGrant: row.organizationGrants.length > 0,
        preference: row.preferences[0]?.preference ?? 'FOLLOW_DEFAULTS',
        administer: true,
        manageCloud: canManageCloud(membership.role),
        instance: null,
      }),
    ),
    nextCursor: last
      ? encodeCursor(
          {
            v: 1,
            scope: cursorScope,
            createdAt: last.createdAt.toISOString(),
            externalId: last.externalId,
          },
          actor.id,
        )
      : null,
  };
  return {
    ...projectedPage,
    revision: pageRevision(projectedPage, options.cursor, limit),
  };
}
