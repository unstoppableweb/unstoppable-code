import {
  REVISION_DETAIL_INCLUDE,
  projectSharedContainerRevision,
} from './revision-detail';
import type {
  DismissedSharedContainerSummary,
  SharedContainerCapability,
  SharedContainerDetail,
  SharedContainerSummary,
} from '@canopy/protocol/shared-containers';
import {
  DEFAULT_SHARED_CONTAINER_LIST_LIMIT,
  MAX_SHARED_CONTAINER_LIST_LIMIT,
} from '@canopy/protocol/shared-containers';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
} from '@/lib/pagination/keyset-cursor';
import { clampPageLimit } from '@/lib/pagination/page-limit';
import { prisma } from '@/lib/prisma';
import {
  resolveContainerAccess,
  resolveDismissedContainerAccess,
} from './container-auth';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';
import type { Prisma } from '../../../generated/client';
import { CONTAINER_INCLUDE } from './container-relations';
import { SharedContainerServiceError } from './shared-container-errors';
import {
  cloudChatOwnerUserWhere,
  isCloudChatRecipientIdentityEligible,
  type CloudChatEligibilitySubject,
} from './cloud-chat-eligibility';
import { isCloudChatSharingEnabledForUserId } from '@/lib/feature-flags/cloud-chat-sharing';
import { cloudChatOwnersWithAgentTasks } from '@/lib/cloud/cloud-chat-access';
import { claimPendingSharedContainerInvites } from './pending-invite-service';
import { SharedResourceAuthError } from '@/lib/shared-resources/shared-resource-auth';

type ContainerRecord = Prisma.SharedContainerGetPayload<{
  include: typeof CONTAINER_INCLUDE;
}>;

export interface SharedContainerListOptions {
  limit?: number;
  cursor?: string;
  surface?: 'account' | 'desktop';
  /**
   * Additional owner-organization visibility for a delegated account reader.
   * When omitted, existing browser and V1 callers retain their current view.
   * On an unscoped account read this expands the direct/personal lane to
   * connection-permitted organizations; it never grants organization access
   * by itself.
   */
  allowedOrganizationIds?: readonly number[];
  /**
   * Organization lists only: list cloud chat shares and nothing else. Set by
   * the web core's `core.sharing.*` lists (CAN-6046); REST never sets it.
   */
  cloudChatsOnly?: boolean;
}

export interface SharedContainerOwnerListOptions extends SharedContainerListOptions {
  worktreeId?: string;
}

export interface SharedContainerPage<T> {
  items: T[];
  nextCursor: string | null;
}

function toSummary(
  container: ContainerRecord,
  capabilities: readonly SharedContainerCapability[],
  organizationExternalId?: string,
  access: 'organization' | 'direct' = 'organization',
): SharedContainerSummary {
  const resolvedOrganizationId =
    organizationExternalId ??
    container.ownerMembership?.organization.externalId;
  return {
    id: container.externalId,
    ...(resolvedOrganizationId
      ? { organizationId: resolvedOrganizationId }
      : {}),
    ownerUserId: container.ownerUser.externalId,
    owner: {
      userId: container.ownerUser.externalId,
      name: container.ownerUser.name,
      ...(container.ownerUser.image
        ? { image: container.ownerUser.image }
        : {}),
    },
    ...(container.ownerMembership
      ? { organizationName: container.ownerMembership.organization.name }
      : {}),
    access,
    ...(container.worktree
      ? { worktreeId: container.worktree.externalId }
      : {}),
    ...(container.cloudChat
      ? {
          cloudChatId: container.cloudChat.externalId,
          ...(container.cloudChat.workspace
            ? {
                cloudWorkspace: {
                  id: container.cloudChat.workspace.externalId,
                  name: container.cloudChat.workspace.name,
                },
              }
            : {}),
        }
      : {}),
    backend: container.containerType === 'CLOUD_CHAT' ? 'cloud' : 'desktop',
    containerType: container.containerType,
    title:
      container.containerType === 'CLOUD_CHAT'
        ? (container.cloudChat?.title ?? container.title)
        : container.title,
    revision: container.revision,
    capabilities: [...capabilities],
    createdAt: container.createdAt.toISOString(),
    updatedAt: container.updatedAt.toISOString(),
  };
}

/**
 * One cloud chat share as its recipient's organization listing reports it
 * (`listSharedWithMe`), for a caller that has already authorized the
 * recipient: the `/chat/<chatId>` route hands it to the page (REG-3030).
 * `null` when the container is gone or is not a cloud chat.
 */
export async function getRecipientCloudChatSummary(
  containerId: number,
  capabilities: readonly SharedContainerCapability[],
  organizationExternalId: string,
): Promise<SharedContainerSummary | null> {
  const container = await prisma.sharedContainer.findUnique({
    where: { id: containerId },
    include: CONTAINER_INCLUDE,
  });
  if (container?.containerType !== 'CLOUD_CHAT') return null;
  return toSummary(
    container,
    capabilities,
    organizationExternalId,
    'organization',
  );
}

async function authorizeOrgMembership(
  userId: number,
  organizationExternalId: string,
) {
  return requireMembership(userId, organizationExternalId);
}

async function authorizeOrg(userId: number, organizationExternalId: string) {
  return authorizeOrgMembership(userId, organizationExternalId);
}

export async function listSharedByMe(
  user: Pick<CurrentCanopyApiUser, 'id'>,
  organizationExternalId: string | undefined,
  opts: SharedContainerOwnerListOptions = {},
): Promise<SharedContainerPage<SharedContainerSummary>> {
  // Owner management reads require organization membership.
  const membership = organizationExternalId
    ? await authorizeOrgMembership(user.id, organizationExternalId)
    : null;
  const limit = clampPageLimit(
    opts.limit,
    DEFAULT_SHARED_CONTAINER_LIST_LIMIT,
    MAX_SHARED_CONTAINER_LIST_LIMIT,
  );
  const cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;
  const cloudChatOwnerFilters: Prisma.SharedContainerWhereInput[] =
    opts.surface === 'desktop'
      ? []
      : membership !== null
        ? [
            {
              containerType: 'CLOUD_CHAT',
              ownerMembership: {
                is: {
                  user: cloudChatOwnerUserWhere(membership.orgId),
                },
              },
              cloudChat: {
                archivedAt: null,
                purgedAt: null,
                workspace: { archivedAt: null, purgedAt: null },
              },
            },
          ]
        : (opts.allowedOrganizationIds ?? []).map((organizationId) => ({
            organizationId,
            containerType: 'CLOUD_CHAT',
            ownerMembership: {
              is: {
                user: cloudChatOwnerUserWhere(organizationId),
              },
            },
            cloudChat: {
              archivedAt: null,
              purgedAt: null,
              workspace: { archivedAt: null, purgedAt: null },
            },
          }));
  const nonCloudChatFilter: Prisma.SharedContainerWhereInput = {
    containerType: { not: 'CLOUD_CHAT' },
  };
  const surfaceFilter: Prisma.SharedContainerWhereInput = opts.cloudChatsOnly
    ? { OR: cloudChatOwnerFilters }
    : cloudChatOwnerFilters.length === 0
      ? nonCloudChatFilter
      : {
          // The non-cloud arm preserves existing worktree listing behavior;
          // only CLOUD_CHAT rows take the consolidated owner predicate.
          OR: [nonCloudChatFilter, ...cloudChatOwnerFilters],
        };
  const organizationScopeFilter: Prisma.SharedContainerWhereInput =
    membership !== null
      ? { organizationId: membership.orgId }
      : opts.allowedOrganizationIds === undefined
        ? { organizationId: null }
        : {
            OR: [
              { organizationId: null },
              ...(opts.allowedOrganizationIds.length === 0
                ? []
                : [
                    {
                      organizationId: { in: [...opts.allowedOrganizationIds] },
                    },
                  ]),
            ],
          };
  const cursorFilter: Prisma.SharedContainerWhereInput | null = cursor
    ? {
        OR: [
          { updatedAt: { lt: new Date(cursor.ts) } },
          {
            updatedAt: new Date(cursor.ts),
            externalId: { lt: cursor.id },
          },
        ],
      }
    : null;
  const rows = await prisma.sharedContainer.findMany({
    where: {
      ownerUserId: user.id,
      ...(membership === null ? {} : { organizationId: membership.orgId }),
      AND: [
        {
          OR: [
            { grants: { some: {} } },
            // A recipient who removed the share can still restore it, so the
            // owner keeps the container listed to see and revoke that row.
            { dismissals: { some: {} } },
            { pendingInvites: { some: {} } },
            { link: { isNot: null } },
          ],
        },
        ...(membership === null ? [organizationScopeFilter] : []),
        ...(cursorFilter ? [surfaceFilter, cursorFilter] : []),
      ],
      ...(cursorFilter ? {} : surfaceFilter),
      ...(opts.worktreeId ? { worktree: { externalId: opts.worktreeId } } : {}),
    },
    include: CONTAINER_INCLUDE,
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
  });
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) =>
      toSummary(
        row,
        row.containerType === 'CLOUD_CHAT' ? ['VIEW', 'PROMPT'] : ['VIEW'],
        organizationExternalId,
        organizationExternalId
          ? 'organization'
          : row.organizationId === null
            ? 'direct'
            : 'organization',
      ),
    ),
    nextCursor:
      rows.length > limit && last
        ? encodeKeysetCursor({
            ts: last.updatedAt.toISOString(),
            id: last.externalId,
          })
        : null,
  };
}

interface RecipientGrantRow {
  readonly capabilities: readonly SharedContainerCapability[];
  readonly container: Pick<ContainerRecord, 'containerType' | 'ownerUserId'>;
}

/**
 * The owners of the `PROMPT` cloud chat grants in `rows` who have background
 * tasks on, or none while cloud chat sharing is off and every chat is VIEW.
 */
function cloudChatOwnersWithAgentTasksIn(
  rows: readonly RecipientGrantRow[],
  cloudChatSharingEnabled: boolean,
): Promise<ReadonlySet<number>> {
  return cloudChatOwnersWithAgentTasks(
    cloudChatSharingEnabled
      ? rows.flatMap((row) =>
          row.container.containerType === 'CLOUD_CHAT' &&
          row.capabilities.includes('PROMPT')
            ? [row.container.ownerUserId]
            : [],
        )
      : [],
  );
}

/**
 * A recipient's capabilities on an organization grant, as
 * `resolveCloudChatAccess` answers them for a cloud chat: VIEW while cloud
 * chat sharing is off, and VIEW in
 * place of `PROMPT` while background tasks are on for the chat's owner
 * (REG-3074 C2).
 */
function recipientCapabilities(
  row: RecipientGrantRow,
  cloudChatsViewOnly: boolean,
  ownersWithAgentTasks: ReadonlySet<number>,
): readonly SharedContainerCapability[] {
  if (row.container.containerType !== 'CLOUD_CHAT') return row.capabilities;
  if (cloudChatsViewOnly) return ['VIEW'];
  return row.capabilities.includes('PROMPT') &&
    ownersWithAgentTasks.has(row.container.ownerUserId)
    ? ['VIEW']
    : row.capabilities;
}

interface AggregatedRecipientOrganization {
  readonly id: number;
  readonly externalId: string;
  readonly canListCloudChats: boolean;
}

async function recipientOrganizationsForAccountList(
  user: CurrentCanopyApiUser,
  organizationIds: readonly number[],
): Promise<AggregatedRecipientOrganization[]> {
  if (organizationIds.length === 0) return [];
  const organizations = await prisma.organization.findMany({
    where: {
      id: { in: [...new Set(organizationIds)] },
      personalOwnerUserId: null,
      deletedAt: null,
    },
    select: { id: true, externalId: true },
  });
  const resolved = await Promise.all(
    organizations.map(async (organization) => {
      try {
        const membership = await authorizeOrgMembership(
          user.id,
          organization.externalId,
        );
        if (membership.orgId !== organization.id) return null;
        return {
          id: organization.id,
          externalId: organization.externalId,
          canListCloudChats: isCloudChatRecipientIdentityEligible(
            user,
            organization.id,
          ),
        };
      } catch (error) {
        if (error instanceof TeamServiceError && error.status === 404) {
          return null;
        }
        throw error;
      }
    }),
  );
  return resolved.flatMap((organization) =>
    organization === null ? [] : [organization],
  );
}

async function listAggregatedSharedWithMe(
  user: CurrentCanopyApiUser,
  opts: SharedContainerListOptions & {
    allowedOrganizationIds: readonly number[];
  },
): Promise<SharedContainerPage<SharedContainerSummary>> {
  const organizations = await recipientOrganizationsForAccountList(
    user,
    opts.allowedOrganizationIds,
  );
  const limit = clampPageLimit(
    opts.limit,
    DEFAULT_SHARED_CONTAINER_LIST_LIMIT,
    MAX_SHARED_CONTAINER_LIST_LIMIT,
  );
  const cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;
  const cloudChatSharingEnabled =
    opts.surface !== 'desktop' &&
    (await isCloudChatSharingEnabledForUserId(user.id));
  const organizationBranches: Prisma.SharedContainerGrantWhereInput[] =
    organizations.map((organization) => {
      const containerFilters: Prisma.SharedContainerWhereInput[] = [
        { containerType: { not: 'CLOUD_CHAT' as const } },
        ...(organization.canListCloudChats
          ? [
              {
                containerType: 'CLOUD_CHAT' as const,
                ownerUserId: { not: user.id },
                ownerMembership: {
                  is: {
                    user: cloudChatOwnerUserWhere(organization.id),
                  },
                },
                cloudChat: {
                  archivedAt: null,
                  purgedAt: null,
                  workspace: { archivedAt: null, purgedAt: null },
                },
              },
            ]
          : []),
      ];
      return {
        audience: 'ORGANIZATION',
        organizationId: organization.id,
        recipientUserId: user.id,
        container: { OR: containerFilters },
      };
    });
  const directOrganizationIds = [...new Set(opts.allowedOrganizationIds)];
  const branches: Prisma.SharedContainerGrantWhereInput[] = [
    {
      audience: 'DIRECT',
      recipientUserId: user.id,
      container: {
        containerType: { not: 'CLOUD_CHAT' },
        OR: [
          { organizationId: null },
          ...(directOrganizationIds.length === 0
            ? []
            : [{ organizationId: { in: directOrganizationIds } }]),
        ],
      },
    },
    ...organizationBranches,
  ];
  const findPage = (pageCursor: typeof cursor) => {
    const filters: Prisma.SharedContainerGrantWhereInput[] = [
      { OR: branches },
      ...(pageCursor
        ? [
            {
              OR: [
                { updatedAt: { lt: new Date(pageCursor.ts) } },
                {
                  updatedAt: new Date(pageCursor.ts),
                  externalId: { lt: pageCursor.id },
                },
              ],
            },
          ]
        : []),
    ];
    return prisma.sharedContainerGrant.findMany({
      where: { AND: filters },
      include: { container: { include: CONTAINER_INCLUDE } },
      orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
      take: limit + 1,
    });
  };
  type AggregatedGrantRow = Awaited<ReturnType<typeof findPage>>[number];
  const organizationById = new Map(
    organizations.map((organization) => [organization.id, organization]),
  );
  const authorized: Array<{
    readonly row: AggregatedGrantRow;
    readonly summary: SharedContainerSummary;
  }> = [];
  let scanCursor = cursor;
  let exhausted = false;
  while (authorized.length <= limit && !exhausted) {
    const rows = await findPage(scanCursor);
    const ownersWithAgentTasks = await cloudChatOwnersWithAgentTasksIn(
      rows,
      cloudChatSharingEnabled,
    );
    for (const row of rows) {
      if (row.audience === 'DIRECT') {
        try {
          await resolveContainerAccess(user, row.container.externalId);
        } catch (error) {
          if (!(error instanceof SharedResourceAuthError)) throw error;
          continue;
        }
        authorized.push({
          row,
          summary: toSummary(
            row.container,
            row.capabilities,
            undefined,
            'direct',
          ),
        });
      } else {
        if (row.organizationId === null) continue;
        const organization = organizationById.get(row.organizationId);
        if (organization === undefined) continue;
        authorized.push({
          row,
          summary: toSummary(
            row.container,
            recipientCapabilities(
              row,
              !cloudChatSharingEnabled,
              ownersWithAgentTasks,
            ),
            organization.externalId,
            'organization',
          ),
        });
      }
      if (authorized.length > limit) break;
    }
    exhausted = rows.length <= limit;
    const lastScanned = rows[rows.length - 1];
    if (!exhausted && lastScanned) {
      scanCursor = {
        ts: lastScanned.updatedAt.toISOString(),
        id: lastScanned.externalId,
      };
    }
  }
  const page = authorized.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(({ summary }) => summary),
    nextCursor:
      authorized.length > limit && last
        ? encodeKeysetCursor({
            ts: last.row.updatedAt.toISOString(),
            id: last.row.externalId,
          })
        : null,
  };
}

export async function listSharedWithMe(
  user: CurrentCanopyApiUser,
  organizationExternalId: string | undefined,
  opts: SharedContainerListOptions = {},
): Promise<SharedContainerPage<SharedContainerSummary>> {
  await claimPendingSharedContainerInvites(user.id);
  if (!organizationExternalId) {
    if (opts.allowedOrganizationIds !== undefined) {
      return listAggregatedSharedWithMe(user, {
        ...opts,
        allowedOrganizationIds: opts.allowedOrganizationIds,
      });
    }
    return listDirectSharedWithMe(user, opts);
  }
  return listOrganizationSharedWithMe(user, organizationExternalId, opts);
}

/**
 * One organization's `listSharedWithMe` rows without the pending-invite
 * claim: a pure read that needs only the caller's eligibility facts. The web
 * core's `core.sharing.chats.sharedWithMe.list` calls it (CAN-6046).
 */
export async function listOrganizationSharedWithMe(
  user: CloudChatEligibilitySubject,
  organizationExternalId: string,
  opts: SharedContainerListOptions = {},
): Promise<SharedContainerPage<SharedContainerSummary>> {
  const membership = await authorizeOrgMembership(
    user.id,
    organizationExternalId,
  );
  const limit = clampPageLimit(
    opts.limit,
    DEFAULT_SHARED_CONTAINER_LIST_LIMIT,
    MAX_SHARED_CONTAINER_LIST_LIMIT,
  );
  const cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;
  const recipientCanListCloudChats = isCloudChatRecipientIdentityEligible(
    user,
    membership.orgId,
  );
  const cloudChatSharingEnabled =
    opts.surface !== 'desktop' &&
    (await isCloudChatSharingEnabledForUserId(user.id));
  const browserContainerFilters: Prisma.SharedContainerWhereInput[] = [
    ...(opts.cloudChatsOnly
      ? []
      : [{ containerType: { not: 'CLOUD_CHAT' as const } }]),
    ...(recipientCanListCloudChats
      ? [
          {
            containerType: 'CLOUD_CHAT' as const,
            ownerUserId: { not: user.id },
            ownerMembership: {
              is: { user: cloudChatOwnerUserWhere(membership.orgId) },
            },
            cloudChat: {
              archivedAt: null,
              purgedAt: null,
              workspace: { archivedAt: null, purgedAt: null },
            },
          },
        ]
      : []),
  ];
  const rows = await prisma.sharedContainerGrant.findMany({
    where: {
      organizationId: membership.orgId,
      audience: 'ORGANIZATION',
      recipientUserId: user.id,
      container:
        opts.surface === 'desktop'
          ? { containerType: { not: 'CLOUD_CHAT' as const } }
          : {
              OR: browserContainerFilters,
            },
      ...(cursor
        ? {
            OR: [
              { updatedAt: { lt: new Date(cursor.ts) } },
              {
                updatedAt: new Date(cursor.ts),
                externalId: { lt: cursor.id },
              },
            ],
          }
        : {}),
    },
    include: { container: { include: CONTAINER_INCLUDE } },
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
  });
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const ownersWithAgentTasks = await cloudChatOwnersWithAgentTasksIn(
    page,
    cloudChatSharingEnabled,
  );
  return {
    items: page.map((row) =>
      toSummary(
        row.container,
        recipientCapabilities(
          row,
          !cloudChatSharingEnabled,
          ownersWithAgentTasks,
        ),
        organizationExternalId,
        'organization',
      ),
    ),
    nextCursor:
      rows.length > limit && last
        ? encodeKeysetCursor({
            ts: last.updatedAt.toISOString(),
            id: last.externalId,
          })
        : null,
  };
}

async function listDirectSharedWithMe(
  user: CurrentCanopyApiUser,
  opts: SharedContainerListOptions,
): Promise<SharedContainerPage<SharedContainerSummary>> {
  const limit = clampPageLimit(
    opts.limit,
    DEFAULT_SHARED_CONTAINER_LIST_LIMIT,
    MAX_SHARED_CONTAINER_LIST_LIMIT,
  );
  const cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;
  const findPage = (pageCursor: typeof cursor) =>
    prisma.sharedContainerGrant.findMany({
      where: {
        audience: 'DIRECT',
        recipientUserId: user.id,
        container: {
          containerType: { not: 'CLOUD_CHAT' },
          ...(opts.allowedOrganizationIds === undefined
            ? {}
            : {
                OR: [
                  { organizationId: null },
                  { organizationId: { in: [...opts.allowedOrganizationIds] } },
                ],
              }),
        },
        ...(pageCursor
          ? {
              OR: [
                { updatedAt: { lt: new Date(pageCursor.ts) } },
                {
                  updatedAt: new Date(pageCursor.ts),
                  externalId: { lt: pageCursor.id },
                },
              ],
            }
          : {}),
      },
      include: { container: { include: CONTAINER_INCLUDE } },
      orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
      take: limit + 1,
    });
  type DirectGrantRow = Awaited<ReturnType<typeof findPage>>[number];
  const authorized: DirectGrantRow[] = [];
  let scanCursor = cursor;
  let exhausted = false;
  while (authorized.length <= limit && !exhausted) {
    const rows = await findPage(scanCursor);
    for (const row of rows) {
      try {
        await resolveContainerAccess(user, row.container.externalId);
        authorized.push(row);
        if (authorized.length > limit) break;
      } catch (error) {
        if (!(error instanceof SharedResourceAuthError)) throw error;
        // Authorization changes suspend the row without deleting it. Keep
        // scanning so suspended rows cannot starve accessible later pages.
      }
    }
    exhausted = rows.length <= limit;
    const lastScanned = rows[rows.length - 1];
    if (!exhausted && lastScanned) {
      scanCursor = {
        ts: lastScanned.updatedAt.toISOString(),
        id: lastScanned.externalId,
      };
    }
  }
  const page = authorized.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) =>
      toSummary(row.container, row.capabilities, undefined, 'direct'),
    ),
    nextCursor:
      authorized.length > limit && last
        ? encodeKeysetCursor({
            ts: last.updatedAt.toISOString(),
            id: last.externalId,
          })
        : null,
  };
}

/**
 * Shares the caller removed and may still restore. Organization-scoped when an
 * organization is given, direct rows otherwise, like `listSharedWithMe`. Every
 * row passes the live-grant evaluator over its tombstone, so a share that a
 * fresh grant could not authorize now is absent instead of restorable. The
 * scan is the same filter loop as `listDirectSharedWithMe` and is bounded by
 * the caller's own removals: only a recipient's dismiss writes a row for them.
 */
export async function listDismissedWithMe(
  user: CurrentCanopyApiUser,
  organizationExternalId: string | undefined,
  opts: SharedContainerListOptions = {},
): Promise<SharedContainerPage<DismissedSharedContainerSummary>> {
  const membership = organizationExternalId
    ? await authorizeOrgMembership(user.id, organizationExternalId)
    : null;
  const limit = clampPageLimit(
    opts.limit,
    DEFAULT_SHARED_CONTAINER_LIST_LIMIT,
    MAX_SHARED_CONTAINER_LIST_LIMIT,
  );
  const cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;
  const findPage = (pageCursor: typeof cursor) =>
    prisma.sharedContainerDismissal.findMany({
      where: {
        recipientUserId: user.id,
        ...(membership
          ? { audience: 'ORGANIZATION', organizationId: membership.orgId }
          : { audience: 'DIRECT' }),
        container: { containerType: { not: 'CLOUD_CHAT' } },
        ...(pageCursor
          ? {
              OR: [
                { createdAt: { lt: new Date(pageCursor.ts) } },
                {
                  createdAt: new Date(pageCursor.ts),
                  grantExternalId: { lt: pageCursor.id },
                },
              ],
            }
          : {}),
      },
      include: { container: { select: { externalId: true } } },
      orderBy: [{ createdAt: 'desc' }, { grantExternalId: 'desc' }],
      take: limit + 1,
    });
  type DismissalRow = Awaited<ReturnType<typeof findPage>>[number];
  const authorized: Array<{
    row: DismissalRow;
    summary: DismissedSharedContainerSummary;
  }> = [];
  let scanCursor = cursor;
  let exhausted = false;
  while (authorized.length <= limit && !exhausted) {
    const rows = await findPage(scanCursor);
    for (const row of rows) {
      try {
        const access = await resolveDismissedContainerAccess(
          user,
          row,
          organizationExternalId,
        );
        authorized.push({
          row,
          summary: {
            ...toSummary(
              access.container,
              row.capabilities,
              organizationExternalId,
              access.access,
            ),
            dismissedAt: row.createdAt.toISOString(),
          },
        });
        if (authorized.length > limit) break;
      } catch (error) {
        if (!(error instanceof SharedResourceAuthError)) throw error;
        // Suspended, not deleted: it may pass again later. Keep scanning so
        // unrestorable rows cannot starve restorable later pages.
      }
    }
    exhausted = rows.length <= limit;
    const lastScanned = rows[rows.length - 1];
    if (!exhausted && lastScanned) {
      scanCursor = {
        ts: lastScanned.createdAt.toISOString(),
        id: lastScanned.grantExternalId,
      };
    }
  }
  const page = authorized.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(({ summary }) => summary),
    nextCursor:
      authorized.length > limit && last
        ? encodeKeysetCursor({
            ts: last.row.createdAt.toISOString(),
            id: last.row.grantExternalId,
          })
        : null,
  };
}

export async function resolveLatestAccessibleRevision(
  user: Pick<CurrentCanopyApiUser, 'id'>,
  organizationExternalId: string | undefined,
  containerExternalId: string,
  packageClientVersion = 0,
): Promise<SharedContainerDetail> {
  const access = await resolveContainerAccess(
    user,
    containerExternalId,
    organizationExternalId,
  );
  if (access.container.containerType === 'CLOUD_CHAT') {
    throw new SharedContainerServiceError(404, 'Shared container not found');
  }
  const latestRevision = await prisma.sharedContainerRevision.findFirst({
    where: {
      containerId: access.container.id,
      revision: access.container.revision,
      // A retired revision is not readable and its package link is gone, so
      // it must not be projected as the latest revision.
      retirement: null,
    },
    include: REVISION_DETAIL_INCLUDE,
  });
  return {
    ...toSummary(
      access.container,
      access.capabilities,
      organizationExternalId,
      access.access,
    ),
    latestRevision: latestRevision
      ? projectSharedContainerRevision(latestRevision, packageClientVersion)
      : undefined,
  };
}

export { authorizeOrg, authorizeOrgMembership, toSummary, CONTAINER_INCLUDE };
