import type {
  CreateSharedContainerGrantResponse,
  SharedContainerCreateRequest,
  SharedContainerGrantSummary,
  SharedContainerMemberSummary,
} from '@canopy/protocol/shared-containers';
import {
  DEFAULT_SHARED_CONTAINER_LIST_LIMIT,
  MAX_SHARED_CONTAINER_LIST_LIMIT,
  SHARED_CONTAINER_CLOUD_CHAT_OWNER_ORGANIZATION_MISMATCH_ERROR_CODE,
  SHARED_CONTAINER_GRANT_NOT_FOUND_ERROR_CODE,
  SHARED_CONTAINER_INSUFFICIENT_ROLE_ERROR_CODE,
} from '@canopy/protocol/shared-containers';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
} from '@/lib/pagination/keyset-cursor';
import { clampPageLimit } from '@/lib/pagination/page-limit';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import { getOwnedChat } from '@/lib/cloud/cloud-service';
import { lockCloudWorkspace } from '@/lib/cloud/cloud-workspace-lock';
import { isCloudChatSharingEnabledForUserId } from '@/lib/feature-flags/cloud-chat-sharing';
import { isUuid } from '@/lib/uuid';
import { Prisma } from '../../../generated/client';
import { resolveContainerAccess } from './container-auth';
import {
  authorizeOrg,
  authorizeOrgMembership,
  type SharedContainerListOptions,
  type SharedContainerPage,
  toSummary,
} from './container-service';
import { CONTAINER_INCLUDE } from './container-relations';
import { SharedContainerServiceError } from './shared-container-errors';
import {
  cloudChatOwnerEligibilitySql,
  cloudChatRecipientEligibilitySql,
  cloudChatRecipientUserWhere,
  evaluateCloudChatOwnerEligibility,
  evaluateCloudChatOwnerIdentityEligibility,
} from './cloud-chat-eligibility';
import { SHARED_CONTAINER_RETIRED_CODE } from './retired';

type ContainerWithRelations = Prisma.SharedContainerGetPayload<{
  include: typeof CONTAINER_INCLUDE;
}>;

interface LockedCloudChatGrantSubjects {
  cloudChatId: number;
  recipientUserId: number;
  ownerId: number;
  ownerStatus: 'PENDING' | 'ACTIVE' | 'INACTIVE';
  ownerRole: 'VIEWER' | 'DEVELOPER' | 'ADMIN';
  ownerIsAnonymous: boolean;
  ownerIsEligible: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function prismaErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function postgresErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  let adapterError: Record<string, unknown> | null = error;
  if (isRecord(error.meta) && isRecord(error.meta.driverAdapterError)) {
    adapterError = error.meta.driverAdapterError;
  }
  if (!isRecord(adapterError.cause)) return undefined;
  const payload = adapterError.cause;
  if (typeof payload.code === 'string') return payload.code;
  return typeof payload.originalCode === 'string'
    ? payload.originalCode
    : undefined;
}

async function lockCloudChatGrantSubjects(
  tx: Prisma.TransactionClient,
  organizationId: number,
  ownerUserId: number,
  cloudChatExternalId: string,
  recipientExternalId: string,
): Promise<LockedCloudChatGrantSubjects> {
  const chat = await tx.cloudChat.findUnique({
    where: { externalId: cloudChatExternalId },
    select: { id: true, workspaceId: true },
  });
  if (!chat) throw new SharedContainerServiceError(404, 'Cloud chat not found');
  // Workspace archive holds this lock before invalidating its chats.
  await lockCloudWorkspace(tx, chat.workspaceId);
  const [locked] = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM cloud_chats
    WHERE id = ${chat.id} AND workspace_id = ${chat.workspaceId} FOR UPDATE
  `;
  if (!locked)
    throw new SharedContainerServiceError(404, 'Cloud chat not found');
  const rows = await tx.$queryRaw<LockedCloudChatGrantSubjects[]>(Prisma.sql`
    SELECT
      c.id AS "cloudChatId",
      recipient_membership.user_id AS "recipientUserId",
      owner_user.id AS "ownerId",
      owner_user.status AS "ownerStatus",
      owner_user.role AS "ownerRole",
      owner_user.is_anonymous AS "ownerIsAnonymous",
      (${cloudChatOwnerEligibilitySql(organizationId)}) AS "ownerIsEligible"
    FROM cloud_chats c
    INNER JOIN cloud_workspaces w ON w.id = c.workspace_id
    INNER JOIN cloud_accounts a ON a.id = w.account_id
    INNER JOIN users owner_user ON owner_user.id = a.user_id
    INNER JOIN organization_users owner_membership
      ON owner_membership.organization_id = ${organizationId}
      AND owner_membership.user_id = ${ownerUserId}
    INNER JOIN organization_users recipient_membership
      ON recipient_membership.organization_id = ${organizationId}
    INNER JOIN users recipient_user
      ON recipient_user.id = recipient_membership.user_id
    WHERE c.id = ${locked.id}
      AND c.external_id = ${cloudChatExternalId}::uuid
      AND a.user_id = ${ownerUserId}
      -- Memory exposure survives consent withdrawal and snapshot cleanup.
      AND c.memory_used_at IS NULL
      AND c.protocol_version = 2
      AND c.provisioning_state = 'READY'::"CloudProvisioningState"
      AND c.archived_at IS NULL
      AND c.purged_at IS NULL
      AND w.archived_at IS NULL
      -- CAN-3458: an organization-owned workspace's chats may be shared only
      -- into that organization. Re-checked under the row lock so the P2002
      -- retry and a container re-home cannot slip past the pre-check.
      AND (
        w.owner_organization_id IS NULL
        OR w.owner_organization_id = ${organizationId}
      )
      AND recipient_user.external_id = ${recipientExternalId}::uuid
      AND (${cloudChatRecipientEligibilitySql(organizationId, ownerUserId)})
    FOR UPDATE OF owner_user, recipient_user
    FOR KEY SHARE OF a, owner_membership,
      recipient_membership
  `);
  const row = rows[0];
  if (rows.length !== 1 || !row) {
    throw new SharedContainerServiceError(404, 'Cloud chat not found');
  }
  const ownerEligibility = evaluateCloudChatOwnerEligibility(
    {
      id: row.ownerId,
      status: row.ownerStatus,
      role: row.ownerRole,
      isAnonymous: row.ownerIsAnonymous,
      organizationIds: [organizationId],
    },
    organizationId,
  );
  if (ownerEligibility === 'not-found') {
    throw new SharedContainerServiceError(404, 'Cloud chat not found');
  }
  if (ownerEligibility === 'insufficient-role') {
    throw new SharedContainerServiceError(
      403,
      'You do not have permission to publish shared resources',
      SHARED_CONTAINER_INSUFFICIENT_ROLE_ERROR_CODE,
    );
  }
  if (!row.ownerIsEligible) {
    throw new SharedContainerServiceError(404, 'Cloud chat not found');
  }
  return row;
}

function mapConcurrentGrantError(
  error: unknown,
): SharedContainerServiceError | null {
  const postgresCode = postgresErrorCode(error);
  if (postgresCode === '40P01' || postgresCode === '40001') {
    return new SharedContainerServiceError(
      409,
      'Concurrent shared-container update conflicted',
    );
  }
  switch (prismaErrorCode(error)) {
    case 'P2002':
    case 'P2034':
      return new SharedContainerServiceError(
        409,
        'Concurrent shared-container update conflicted',
      );
    case 'P2003':
      return new SharedContainerServiceError(
        409,
        'Shared-container source or membership changed',
      );
    case 'P2025':
      return new SharedContainerServiceError(
        404,
        'Source worktree or recipient not found',
      );
    default:
      return null;
  }
}

async function upsertGrantForContainer(
  tx: Prisma.TransactionClient,
  sourceContainer: ContainerWithRelations,
  organizationId: number | null,
  ownerUserId: number,
  recipientUserId: number,
  capabilities: SharedContainerCreateRequest['capabilities'],
) {
  // Every grant writer takes the parent lock before touching a grant row.
  // Revision publication uses the same parent-to-child lock order.
  const locked = await tx.$queryRaw<Array<{ id: number }>>(Prisma.sql`
    SELECT id
    FROM shared_containers
    WHERE id = ${sourceContainer.id}
    FOR UPDATE
  `);
  if (locked.length !== 1) {
    throw new SharedContainerServiceError(
      409,
      'Concurrent shared-container update conflicted',
    );
  }
  let container = await tx.sharedContainer.findUniqueOrThrow({
    where: { id: sourceContainer.id },
    include: CONTAINER_INCLUDE,
  });
  if (container.ownerUserId !== ownerUserId) {
    throw new SharedContainerServiceError(404, 'Source worktree not found');
  }
  if (container.organizationId !== organizationId) {
    // A container with no grants, pending invites, revision/staging lineage, or
    // actor attribution carries no shared authorization, artifact, or
    // collaborator identity state, so it may follow its owner to another
    // organization. The guarded update is also the concurrency lock: once
    // competing shared state exists, re-homing fails closed. The explicit row
    // lock serializes FK checks before the relation filters run under READ
    // COMMITTED, so rows are visible to this snapshot.
    const rehomed = await tx.sharedContainer.updateMany({
      where: {
        id: container.id,
        ownerUserId,
        grants: { none: {} },
        // A removed recipient can still restore, so their tombstone pins the
        // container to its organization exactly like a live grant.
        dismissals: { none: {} },
        pendingInvites: { none: {} },
        revisions: { none: {} },
        stagingSessions: { none: {} },
        turnAttributions: { none: {} },
        link: { is: null },
      },
      data: { organizationId },
    });
    if (rehomed.count !== 1) {
      throw new SharedContainerServiceError(
        409,
        'Source worktree is already shared with another organization',
      );
    }
    container = await tx.sharedContainer.findUniqueOrThrow({
      where: { id: container.id },
      include: CONTAINER_INCLUDE,
    });
  }

  const where = {
    containerId_recipientUserId: {
      containerId: container.id,
      recipientUserId,
    },
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const created = await tx.sharedContainerGrant.createMany({
      data: {
        containerId: container.id,
        organizationId,
        audience: 'ORGANIZATION',
        recipientUserId,
        capabilities,
        viaLinkId: null,
      },
      skipDuplicates: true,
    });
    if (created.count === 1) {
      const grant = await tx.sharedContainerGrant.findUniqueOrThrow({ where });
      return { container, grant, createdGrant: true };
    }
    try {
      const grant = await tx.sharedContainerGrant.update({
        where,
        data: {
          capabilities,
          audience: 'ORGANIZATION',
          organizationId,
          viaLinkId: null,
        },
      });
      return { container, grant, createdGrant: false };
    } catch (error) {
      if (prismaErrorCode(error) !== 'P2025') throw error;
      if (attempt === 1) {
        throw new SharedContainerServiceError(
          409,
          'Concurrent shared-container update conflicted',
        );
      }
    }
  }
  throw new SharedContainerServiceError(
    409,
    'Concurrent shared-container update conflicted',
  );
}

function shareEventSurface(user: CurrentCanopyApiUser): 'API' | 'WEB' {
  // Account routes adapt their cookie session to the API-user contract with
  // apiKeyId 0; persisted API keys always have positive database identities.
  return user.apiKeyId === 0 ? 'WEB' : 'API';
}

function memberSummary(membership: {
  nameOverride: string | null;
  imageOverride: string | null;
  user: { externalId: string; name: string; image: string | null };
}): SharedContainerMemberSummary {
  return {
    userId: membership.user.externalId,
    name: membership.nameOverride ?? membership.user.name,
    ...((membership.imageOverride ?? membership.user.image)
      ? {
          image: membership.imageOverride ?? membership.user.image ?? undefined,
        }
      : {}),
  };
}

interface MemberSearchRow {
  nameOverride: string | null;
  imageOverride: string | null;
  userId: string;
  userName: string;
  userImage: string | null;
}

function memberSearchSummary(
  row: MemberSearchRow,
): SharedContainerMemberSummary {
  return memberSummary({
    nameOverride: row.nameOverride,
    imageOverride: row.imageOverride,
    user: {
      externalId: row.userId,
      name: row.userName,
      image: row.userImage,
    },
  });
}

export async function searchActiveOrganizationMembers(
  user: CurrentCanopyApiUser,
  organizationExternalId: string,
  query: string,
  limit: number,
  teamExternalId?: string,
): Promise<SharedContainerMemberSummary[]> {
  // This picker is shared by worktree and cloud flows, so it intentionally
  // stays an ACTIVE-member search. Cloud grant creation applies the stricter
  // recipient eligibility policy after a person is selected.
  const membership = await authorizeOrg(user.id, organizationExternalId);
  const q = query.trim();
  const searchPattern = `%${q}%`;
  const rows = await prisma.$queryRaw<MemberSearchRow[]>(Prisma.sql`
    SELECT
      ou.name_override AS "nameOverride",
      ou.image_override AS "imageOverride",
      u.external_id::TEXT AS "userId",
      u.name AS "userName",
      u.image AS "userImage"
    FROM organization_users ou
    INNER JOIN users u ON u.id = ou.user_id
    WHERE ou.organization_id = ${membership.orgId}
      AND ou.user_id <> ${user.id}
      AND u.status = 'ACTIVE'::"UserStatus"
      ${
        teamExternalId
          ? Prisma.sql`AND EXISTS (
              SELECT 1
              FROM organization_teams team
              INNER JOIN organization_team_users team_user
                ON team_user.organization_team_id = team.id
              WHERE team.organization_id = ou.organization_id
                AND team.external_id = ${teamExternalId}::uuid
                AND team_user.user_id = ou.user_id
            )`
          : Prisma.empty
      }
      ${
        q
          ? Prisma.sql`AND (
              u.external_id::TEXT = ${q}
              OR ou.name_override ILIKE ${searchPattern}
              OR u.name ILIKE ${searchPattern}
              OR u.email ILIKE ${searchPattern}
            )`
          : Prisma.empty
      }
    ORDER BY
      ${
        q
          ? Prisma.sql`CASE WHEN u.external_id::TEXT = ${q} THEN 0 ELSE 1 END ASC,`
          : Prisma.empty
      }
      COALESCE(ou.name_override, u.name) ASC,
      u.external_id ASC
    LIMIT ${limit}
  `);
  return rows.map(memberSearchSummary);
}

export async function createContainerGrant(
  user: CurrentCanopyApiUser,
  request: SharedContainerCreateRequest,
  surface: 'account' | 'desktop' = 'account',
): Promise<CreateSharedContainerGrantResponse> {
  const recipient = request.recipient ?? {
    kind: 'member' as const,
    userId: request.recipientUserId,
  };
  // Worktree and Cowork shares are retired (CAN-10121); only cloud chats
  // create grants.
  if (request.cloudChatId === undefined) {
    throw new SharedContainerServiceError(
      410,
      'Sharing a whole workspace is no longer available',
      SHARED_CONTAINER_RETIRED_CODE,
    );
  }
  const ownerIdentityEligibility =
    evaluateCloudChatOwnerIdentityEligibility(user);
  if (ownerIdentityEligibility === 'not-found') {
    throw new SharedContainerServiceError(404, 'Cloud chat not found');
  }
  if (ownerIdentityEligibility === 'insufficient-role') {
    throw new SharedContainerServiceError(
      403,
      'You do not have permission to publish shared resources',
      SHARED_CONTAINER_INSUFFICIENT_ROLE_ERROR_CODE,
    );
  }
  const membership = request.organizationId
    ? await authorizeOrg(user.id, request.organizationId)
    : null;

  if (!membership || recipient.kind !== 'member') {
    throw new SharedContainerServiceError(
      400,
      'Cloud chat sharing is organization-only',
    );
  }
  const ownerEligibility = evaluateCloudChatOwnerEligibility(
    user,
    membership.orgId,
  );
  if (ownerEligibility === 'not-found') {
    throw new SharedContainerServiceError(404, 'Cloud chat not found');
  }
  if (ownerEligibility === 'insufficient-role') {
    throw new SharedContainerServiceError(
      403,
      'You do not have permission to publish shared resources',
      SHARED_CONTAINER_INSUFFICIENT_ROLE_ERROR_CODE,
    );
  }
  const cloudChatId = request.cloudChatId;
  if (
    surface === 'desktop' ||
    !(await isCloudChatSharingEnabledForUserId(user.id))
  ) {
    throw new SharedContainerServiceError(404, 'Not found');
  }
  if (
    request.capabilities.length !== 2 ||
    request.capabilities[0] !== 'VIEW' ||
    request.capabilities[1] !== 'PROMPT'
  ) {
    throw new SharedContainerServiceError(
      400,
      'Cloud chat capabilities must be VIEW and PROMPT',
    );
  }
  if (!isUuid(request.cloudChatId) || !isUuid(recipient.userId)) {
    throw new SharedContainerServiceError(404, 'Cloud chat not found');
  }
  const chat = await getOwnedChat(user.id, request.cloudChatId);
  if (!chat || chat.protocolVersion !== 2 || chat.ownerIsGuest) {
    throw new SharedContainerServiceError(404, 'Cloud chat not found');
  }
  // CAN-3458: an org-owned chat carries that organization's capabilities, so
  // it stays inside it. Personal (null) chats carry only personal and global
  // content and may be shared into any organization the owner belongs to.
  const ownerOrganizationId = chat.workspaceOwnerOrganizationId ?? null;
  if (
    ownerOrganizationId !== null &&
    ownerOrganizationId !== membership.orgId
  ) {
    throw new SharedContainerServiceError(
      400,
      'Share this chat with members of the organization that owns its project',
      SHARED_CONTAINER_CLOUD_CHAT_OWNER_ORGANIZATION_MISMATCH_ERROR_CODE,
    );
  }
  const recipientMembership = await prisma.organizationUser.findFirst({
    where: {
      organizationId: membership.orgId,
      user: {
        externalId: recipient.userId,
        ...cloudChatRecipientUserWhere(membership.orgId, user.id),
      },
    },
    include: {
      user: {
        select: { id: true, externalId: true, name: true, image: true },
      },
    },
  });
  if (!recipientMembership) {
    throw new SharedContainerServiceError(404, 'Recipient not found');
  }

  let result: Awaited<ReturnType<typeof upsertGrantForContainer>>;
  try {
    result = await prisma.$transaction(async (tx) => {
      const lockedSubjects = await lockCloudChatGrantSubjects(
        tx,
        membership.orgId,
        user.id,
        cloudChatId,
        recipient.userId,
      );
      // Delete CLOUD_CHAT containers before rolling back to a pre-CAN-3290 image.
      const container = await tx.sharedContainer.upsert({
        where: { cloudChatId: lockedSubjects.cloudChatId },
        create: {
          containerType: 'CLOUD_CHAT',
          cloudChatId: lockedSubjects.cloudChatId,
          organizationId: membership.orgId,
          ownerUserId: user.id,
        },
        update: {},
        include: CONTAINER_INCLUDE,
      });
      return upsertGrantForContainer(
        tx,
        container,
        membership.orgId,
        user.id,
        lockedSubjects.recipientUserId,
        request.capabilities,
      );
    });
  } catch (error) {
    if (prismaErrorCode(error) !== 'P2002') {
      throw mapConcurrentGrantError(error) ?? error;
    }
    try {
      result = await prisma.$transaction(async (tx) => {
        const lockedSubjects = await lockCloudChatGrantSubjects(
          tx,
          membership.orgId,
          user.id,
          cloudChatId,
          recipient.userId,
        );
        const container = await tx.sharedContainer.findUnique({
          where: { cloudChatId: lockedSubjects.cloudChatId },
          include: CONTAINER_INCLUDE,
        });
        if (!container) {
          throw new SharedContainerServiceError(
            409,
            'Concurrent shared-container update conflicted',
          );
        }
        return upsertGrantForContainer(
          tx,
          container,
          membership.orgId,
          user.id,
          lockedSubjects.recipientUserId,
          request.capabilities,
        );
      });
    } catch (retryError) {
      throw mapConcurrentGrantError(retryError) ?? retryError;
    }
  }

  return {
    container: toSummary(
      result.container,
      ['VIEW', 'PROMPT'],
      request.organizationId,
    ),
    grant: {
      id: result.grant.externalId,
      containerId: result.container.externalId,
      recipient: { kind: 'member', ...memberSummary(recipientMembership) },
      capabilities: result.grant.capabilities,
      createdAt: result.grant.createdAt.toISOString(),
      updatedAt: result.grant.updatedAt.toISOString(),
    },
  };
}

export async function listContainerRecipients(
  user: CurrentCanopyApiUser,
  organizationExternalId: string | undefined,
  containerExternalId: string,
  opts: SharedContainerListOptions = {},
): Promise<SharedContainerPage<SharedContainerGrantSummary>> {
  // Match revoke authorization: an owner who remains an organization member
  // must be able to inspect and remove existing grants after billing lapses.
  const access = await resolveContainerAccess(
    user,
    containerExternalId,
    organizationExternalId,
  );
  if (!access.isOwner) {
    throw new SharedContainerServiceError(
      403,
      'Only the owner can list recipients',
    );
  }
  if (
    opts.surface === 'desktop' &&
    access.container.containerType === 'CLOUD_CHAT'
  ) {
    throw new SharedContainerServiceError(404, 'Shared container not found');
  }
  const limit = clampPageLimit(
    opts.limit,
    DEFAULT_SHARED_CONTAINER_LIST_LIMIT,
    MAX_SHARED_CONTAINER_LIST_LIMIT,
  );
  const cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;
  const recipientInclude = {
    recipientMembership: {
      include: {
        user: {
          select: { externalId: true, name: true, image: true },
        },
      },
    },
    recipientUser: {
      select: { externalId: true, name: true, image: true },
    },
  } as const;
  const { grants, pendingInvites, dismissals } = await prisma.$transaction(
    async (tx) => {
      const [grants, pendingInvites, dismissals] = await Promise.all([
        tx.sharedContainerGrant.findMany({
          where: {
            containerId: access.container.id,
            ...(cursor
              ? {
                  OR: [
                    { createdAt: { gt: new Date(cursor.ts) } },
                    {
                      createdAt: new Date(cursor.ts),
                      externalId: { gt: cursor.id },
                    },
                  ],
                }
              : {}),
          },
          include: recipientInclude,
          orderBy: [{ createdAt: 'asc' }, { externalId: 'asc' }],
          take: limit + 1,
        }),
        tx.sharedContainerPendingInvite.findMany({
          where: {
            containerId: access.container.id,
            ...(cursor
              ? {
                  OR: [
                    { createdAt: { gt: new Date(cursor.ts) } },
                    {
                      createdAt: new Date(cursor.ts),
                      externalId: { gt: cursor.id },
                    },
                  ],
                }
              : {}),
          },
          orderBy: [{ createdAt: 'asc' }, { externalId: 'asc' }],
          take: limit + 1,
        }),
        // A removed share keeps the removed grant's id and creation time, so
        // the owner sees the row where it was and can revoke it by that id.
        tx.sharedContainerDismissal.findMany({
          where: {
            containerId: access.container.id,
            ...(cursor
              ? {
                  OR: [
                    { grantCreatedAt: { gt: new Date(cursor.ts) } },
                    {
                      grantCreatedAt: new Date(cursor.ts),
                      grantExternalId: { gt: cursor.id },
                    },
                  ],
                }
              : {}),
          },
          include: recipientInclude,
          orderBy: [{ grantCreatedAt: 'asc' }, { grantExternalId: 'asc' }],
          take: limit + 1,
        }),
      ]);
      return { grants, pendingInvites, dismissals };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  const combined = [
    ...grants.map((grant) => ({
      kind: 'grant' as const,
      row: grant,
      dismissedAt: null,
    })),
    ...pendingInvites.map((invite) => ({
      kind: 'invite' as const,
      row: invite,
      dismissedAt: null,
    })),
    ...dismissals.map((dismissal) => ({
      kind: 'grant' as const,
      row: {
        ...dismissal,
        externalId: dismissal.grantExternalId,
        createdAt: dismissal.grantCreatedAt,
      },
      dismissedAt: dismissal.createdAt,
    })),
  ].sort(
    (left, right) =>
      left.row.createdAt.getTime() - right.row.createdAt.getTime() ||
      left.row.externalId.localeCompare(right.row.externalId),
  );
  const page = combined.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(({ kind, row, dismissedAt }) => {
      if (kind === 'invite') {
        return {
          id: row.externalId,
          containerId: access.container.externalId,
          recipient: {
            kind: 'email' as const,
            email: row.normalizedEmail,
            status: 'invited' as const,
          },
          capabilities: row.capabilities,
          createdAt: row.createdAt.toISOString(),
          updatedAt: (row.lastNotifiedAt ?? row.createdAt).toISOString(),
        };
      }
      const grant = row;
      const member = grant.recipientMembership
        ? memberSummary(grant.recipientMembership)
        : {
            userId: grant.recipientUser.externalId,
            name: grant.recipientUser.name,
            ...(grant.recipientUser.image
              ? { image: grant.recipientUser.image }
              : {}),
          };
      return {
        id: grant.externalId,
        containerId: access.container.externalId,
        recipient: grant.recipientEmail
          ? ({
              kind: 'email',
              email: grant.recipientEmail,
              status: 'invited',
            } as const)
          : ({ kind: 'member', ...member } as const),
        capabilities: grant.capabilities,
        createdAt: grant.createdAt.toISOString(),
        updatedAt: (grant.recipientEmail
          ? (grant.lastNotifiedAt ?? grant.createdAt)
          : grant.updatedAt
        ).toISOString(),
        ...(grant.viaLinkId === null ? {} : { via: 'link' as const }),
        ...(dismissedAt ? { dismissedAt: dismissedAt.toISOString() } : {}),
      };
    }),
    nextCursor:
      combined.length > limit && last
        ? encodeKeysetCursor({
            ts: last.row.createdAt.toISOString(),
            id: last.row.externalId,
          })
        : null,
  };
}

/**
 * Deletes a dismissal row left by a recipient's earlier removal; the owner
 * reaches it by the removed grant's id. It records no share event on purpose:
 * the removal already recorded DISMISSED, and deleting the row changes no
 * one's access.
 */
async function revokeDismissal(
  where: Prisma.SharedContainerDismissalWhereInput,
): Promise<boolean> {
  const deleted = await prisma.sharedContainerDismissal.deleteMany({ where });
  return deleted.count > 0;
}

/** Delete one grant and record the revocation; callers authorize. */
async function revokeGrantRecord(
  actorUserId: number,
  containerExternalId: string,
  containerId: number,
  recipientUserId: number,
  surface: 'API' | 'WEB',
  eventType: 'REVOKED' | 'DISMISSED',
  emitShareEvent: boolean,
  grantExternalId?: string,
): Promise<void> {
  // The database BEFORE DELETE triggers atomically remove stale replay rows
  // and insert/notify the revocation event. They also cover FK cascades.
  // A grantless container is intentionally retained so a later regrant keeps
  // its stable external identity; owner listings hide it until then.
  try {
    const deleted = await prisma.sharedContainerGrant.deleteMany({
      where: {
        containerId,
        recipientUserId,
        ...(grantExternalId ? { externalId: grantExternalId } : {}),
      },
    });
    if (deleted.count === 0) {
      throw new SharedContainerServiceError(
        404,
        'Grant not found',
        SHARED_CONTAINER_GRANT_NOT_FOUND_ERROR_CODE,
      );
    }
  } catch (error) {
    throw mapConcurrentGrantError(error) ?? error;
  }
  if (!emitShareEvent) return;
  await recordShareEvent({
    entityType: 'SHARED_CONTAINER',
    eventType,
    surface,
    audience: 'DIRECT',
    entityExternalId: containerExternalId,
    sharedContainerId: containerId,
    actorUserId,
    targetUserId: recipientUserId,
  });
}

export async function revokeContainerGrant(
  user: CurrentCanopyApiUser,
  organizationExternalId: string,
  containerExternalId: string,
  recipientExternalId: string,
  surface: 'account' | 'desktop' = 'account',
): Promise<void> {
  const membership = await authorizeOrgMembership(
    user.id,
    organizationExternalId,
  );
  const access = await resolveContainerAccess(
    user,
    containerExternalId,
    membership.orgId,
  );
  if (!access.isOwner) {
    throw new SharedContainerServiceError(
      403,
      'Only the owner can revoke access',
    );
  }
  if (
    surface === 'desktop' &&
    access.container.containerType === 'CLOUD_CHAT'
  ) {
    throw new SharedContainerServiceError(404, 'Container not found');
  }
  if (!isUuid(recipientExternalId)) {
    throw new SharedContainerServiceError(400, 'Invalid recipient id');
  }
  const grant = await prisma.sharedContainerGrant.findFirst({
    where: {
      containerId: access.container.id,
      organizationId: membership.orgId,
      recipientMembership: {
        user: { externalId: recipientExternalId },
      },
    },
    select: { recipientUserId: true },
  });
  if (!grant) {
    if (
      await revokeDismissal({
        containerId: access.container.id,
        organizationId: membership.orgId,
        recipientMembership: {
          user: { externalId: recipientExternalId },
        },
      })
    ) {
      return;
    }
    throw new SharedContainerServiceError(
      404,
      'Grant not found',
      SHARED_CONTAINER_GRANT_NOT_FOUND_ERROR_CODE,
    );
  }
  await revokeGrantRecord(
    user.id,
    access.container.externalId,
    access.container.id,
    grant.recipientUserId,
    shareEventSurface(user),
    'REVOKED',
    access.container.containerType !== 'CLOUD_CHAT',
  );
}

export async function revokeContainerGrantById(
  user: CurrentCanopyApiUser,
  organizationExternalId: string | undefined,
  containerExternalId: string,
  grantExternalId: string,
  surface: 'account' | 'desktop' = 'account',
): Promise<void> {
  if (!isUuid(grantExternalId)) {
    throw new SharedContainerServiceError(400, 'Invalid grant id');
  }
  const access = await resolveContainerAccess(
    user,
    containerExternalId,
    organizationExternalId,
  );
  if (!access.isOwner) {
    throw new SharedContainerServiceError(
      403,
      'Only the owner can revoke access',
    );
  }
  if (
    surface === 'desktop' &&
    access.container.containerType === 'CLOUD_CHAT'
  ) {
    throw new SharedContainerServiceError(404, 'Container not found');
  }
  const grant = await prisma.sharedContainerGrant.findFirst({
    where: { containerId: access.container.id, externalId: grantExternalId },
    select: { recipientUserId: true },
  });
  if (grant) {
    await revokeGrantRecord(
      user.id,
      access.container.externalId,
      access.container.id,
      grant.recipientUserId,
      shareEventSurface(user),
      'REVOKED',
      access.container.containerType !== 'CLOUD_CHAT',
      grantExternalId,
    );
    return;
  }
  const revokeTarget = await prisma.$transaction(async (tx) => {
    const [invite] = await tx.$queryRaw<Array<{ id: number }>>(Prisma.sql`
      SELECT id
      FROM shared_container_pending_invites
      WHERE container_id = ${access.container.id}
        AND external_id = ${grantExternalId}::uuid
      FOR UPDATE
    `);
    if (invite) {
      const deleted = await tx.sharedContainerPendingInvite.deleteMany({
        where: {
          id: invite.id,
          containerId: access.container.id,
          externalId: grantExternalId,
        },
      });
      return { deletedCount: deleted.count, recipientUserId: null };
    }
    const claimedGrant = await tx.sharedContainerGrant.findFirst({
      where: {
        containerId: access.container.id,
        externalId: grantExternalId,
      },
      select: { recipientUserId: true },
    });
    return {
      deletedCount: 0,
      recipientUserId: claimedGrant?.recipientUserId ?? null,
    };
  });
  if (revokeTarget.recipientUserId !== null) {
    await revokeGrantRecord(
      user.id,
      access.container.externalId,
      access.container.id,
      revokeTarget.recipientUserId,
      shareEventSurface(user),
      'REVOKED',
      access.container.containerType !== 'CLOUD_CHAT',
      grantExternalId,
    );
    return;
  }
  if (
    revokeTarget.deletedCount === 0 &&
    !(await revokeDismissal({
      containerId: access.container.id,
      grantExternalId,
    }))
  ) {
    throw new SharedContainerServiceError(
      404,
      'Grant not found',
      SHARED_CONTAINER_GRANT_NOT_FOUND_ERROR_CODE,
    );
  }
}

export async function dismissReceivedContainer(
  user: CurrentCanopyApiUser,
  organizationExternalId: string | undefined,
  containerExternalId: string,
  surface: 'account' | 'desktop' = 'account',
): Promise<void> {
  const access = await resolveContainerAccess(
    user,
    containerExternalId,
    organizationExternalId,
  );
  if (access.isOwner) {
    throw new SharedContainerServiceError(
      403,
      'Owners cannot dismiss their container',
    );
  }
  if (
    surface === 'desktop' &&
    access.container.containerType === 'CLOUD_CHAT'
  ) {
    throw new SharedContainerServiceError(404, 'Container not found');
  }
  await revokeGrantRecord(
    user.id,
    access.container.externalId,
    access.container.id,
    user.id,
    shareEventSurface(user),
    'DISMISSED',
    access.container.containerType !== 'CLOUD_CHAT',
  );
}
