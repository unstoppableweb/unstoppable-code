import { SHARED_CONTAINER_GRANT_NOT_FOUND_ERROR_CODE } from '@canopy/protocol/shared-containers';
import type {
  OrganizationExternalShare,
  OrganizationExternalShareListResponse,
} from '@canopy/protocol/settings/organization';
import { canManageExternalShares } from '@canopy/protocol/settings/organization-permissions';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
} from '@/lib/pagination/keyset-cursor';
import { clampPageLimit } from '@/lib/pagination/page-limit';
import { prisma } from '@/lib/prisma';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import {
  requireMembership,
  type ResolvedMembership,
} from '@/lib/teams/team-service';
import { isUuid } from '@/lib/uuid';
import { Prisma } from '../../../generated/client';
import { revokeGrantRecord, shareEventSurface } from './grant-service';
import { SharedContainerServiceError } from './shared-container-errors';

/**
 * Owner/Admin review and removal of an organization's external shares
 * (CAN-3420).
 *
 * "External" is exactly what the organization's "Allow sharing outside the
 * organization" setting suspends: on worktrees and Cowork Work Entries the
 * organization owns, every `DIRECT` grant (an email share with someone who has
 * an account, or a link join from outside), every pending email invitation,
 * and every `DIRECT` share a recipient removed from their own list (they can
 * restore it, so it is still a share). Cloud chats are out of scope.
 *
 * The projection never reveals more than the owner's own Recipients list:
 * every email recipient is `invited`, whether a pending invitation (no
 * account) or an email grant (an account), and recipient-dismissed state is
 * not shown, because both would reveal that an address has an account.
 */

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const EXTERNAL_CONTAINER_TYPES = [
  'CODE_WORKTREE',
  'COWORK_WORK_ENTRY',
] as const;

const NOT_FOUND = (): SharedContainerServiceError =>
  new SharedContainerServiceError(
    404,
    'External share not found',
    SHARED_CONTAINER_GRANT_NOT_FOUND_ERROR_CODE,
  );

async function requireExternalShareManager(
  user: Pick<CurrentCanopyApiUser, 'id'>,
  organizationExternalId: string,
): Promise<ResolvedMembership> {
  const membership = await requireMembership(user.id, organizationExternalId);
  if (membership.isPersonal) {
    throw new SharedContainerServiceError(404, 'Organization not found');
  }
  if (!canManageExternalShares(membership.role)) {
    throw new SharedContainerServiceError(
      403,
      'Only organization owners and admins can manage external shares',
    );
  }
  return membership;
}

function organizationContainers(
  orgId: number,
): Prisma.SharedContainerWhereInput {
  return {
    organizationId: orgId,
    containerType: { in: [...EXTERNAL_CONTAINER_TYPES] },
  };
}

const CONTAINER_SELECT = {
  externalId: true,
  title: true,
  containerType: true,
  ownerUser: { select: { externalId: true, name: true } },
} as const;

type ContainerRow = Prisma.SharedContainerGetPayload<{
  select: typeof CONTAINER_SELECT;
}>;

function containerSummary(
  container: ContainerRow,
): Pick<OrganizationExternalShare, 'container' | 'owner'> {
  return {
    container: {
      id: container.externalId,
      title: container.title,
      kind:
        container.containerType === 'COWORK_WORK_ENTRY'
          ? 'work_entry'
          : 'worktree',
    },
    owner: {
      userId: container.ownerUser.externalId,
      name: container.ownerUser.name,
    },
  };
}

function afterCursor(
  cursor: { ts: string; id: string } | null,
  createdAtField: 'createdAt' | 'grantCreatedAt',
  idField: 'externalId' | 'grantExternalId',
): Record<string, unknown> {
  if (!cursor) return {};
  return {
    OR: [
      { [createdAtField]: { lt: new Date(cursor.ts) } },
      { [createdAtField]: new Date(cursor.ts), [idField]: { lt: cursor.id } },
    ],
  };
}

interface Row {
  id: string;
  createdAt: Date;
  share: OrganizationExternalShare;
}

function recipientFor(
  email: string | null,
  name: string | null,
): OrganizationExternalShare['recipient'] {
  return email
    ? { kind: 'email', email, status: 'invited' }
    : { kind: 'account', name, status: 'joined' };
}

/**
 * One page of the organization's external shares, newest first, merged from
 * grants, pending invitations and recipient-dismissed shares under one
 * keyset cursor.
 */
export async function listOrganizationExternalShares(
  user: Pick<CurrentCanopyApiUser, 'id'>,
  organizationExternalId: string,
  options: { cursor?: string | null; limit?: number } = {},
): Promise<OrganizationExternalShareListResponse> {
  const membership = await requireExternalShareManager(
    user,
    organizationExternalId,
  );
  const limit = clampPageLimit(options.limit, DEFAULT_LIMIT, MAX_LIMIT);
  const cursor = options.cursor ? decodeKeysetCursor(options.cursor) : null;
  const container = organizationContainers(membership.orgId);
  const recipientSelect = { select: { name: true } } as const;

  const { grants, invites, dismissals } = await prisma.$transaction(
    async (tx) => {
      const [grants, invites, dismissals] = await Promise.all([
        tx.sharedContainerGrant.findMany({
          where: {
            audience: 'DIRECT',
            container,
            ...afterCursor(cursor, 'createdAt', 'externalId'),
          },
          select: {
            externalId: true,
            createdAt: true,
            recipientEmail: true,
            recipientUser: recipientSelect,
            container: { select: CONTAINER_SELECT },
          },
          orderBy: [{ createdAt: 'desc' }, { externalId: 'desc' }],
          take: limit + 1,
        }),
        tx.sharedContainerPendingInvite.findMany({
          where: {
            container,
            ...afterCursor(cursor, 'createdAt', 'externalId'),
          },
          select: {
            externalId: true,
            createdAt: true,
            normalizedEmail: true,
            container: { select: CONTAINER_SELECT },
          },
          orderBy: [{ createdAt: 'desc' }, { externalId: 'desc' }],
          take: limit + 1,
        }),
        tx.sharedContainerDismissal.findMany({
          where: {
            audience: 'DIRECT',
            container,
            ...afterCursor(cursor, 'grantCreatedAt', 'grantExternalId'),
          },
          select: {
            grantExternalId: true,
            grantCreatedAt: true,
            recipientEmail: true,
            recipientUser: recipientSelect,
            container: { select: CONTAINER_SELECT },
          },
          orderBy: [{ grantCreatedAt: 'desc' }, { grantExternalId: 'desc' }],
          take: limit + 1,
        }),
      ]);
      return { grants, invites, dismissals };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );

  const rows: Row[] = [
    ...grants.map((grant) => ({
      id: grant.externalId,
      createdAt: grant.createdAt,
      share: {
        id: grant.externalId,
        sharedAt: grant.createdAt.toISOString(),
        ...containerSummary(grant.container),
        recipient: recipientFor(grant.recipientEmail, grant.recipientUser.name),
      },
    })),
    ...invites.map((invite) => ({
      id: invite.externalId,
      createdAt: invite.createdAt,
      share: {
        id: invite.externalId,
        sharedAt: invite.createdAt.toISOString(),
        ...containerSummary(invite.container),
        recipient: recipientFor(invite.normalizedEmail, null),
      },
    })),
    ...dismissals.map((dismissal) => ({
      id: dismissal.grantExternalId,
      createdAt: dismissal.grantCreatedAt,
      share: {
        id: dismissal.grantExternalId,
        sharedAt: dismissal.grantCreatedAt.toISOString(),
        ...containerSummary(dismissal.container),
        recipient: recipientFor(
          dismissal.recipientEmail,
          dismissal.recipientUser.name,
        ),
      },
    })),
  ].sort(
    (left, right) =>
      right.createdAt.getTime() - left.createdAt.getTime() ||
      right.id.localeCompare(left.id),
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => row.share),
    nextCursor:
      rows.length > limit && last
        ? encodeKeysetCursor({ ts: last.createdAt.toISOString(), id: last.id })
        : null,
  };
}

/**
 * Remove one external share right away. The recipient loses access and the
 * owner's Recipients list no longer shows it. The removal is recorded as a
 * `REVOKED` share event with the Owner/Admin as actor; no notification is
 * sent. Anything that is not an external share of this organization's
 * worktrees or Work Entries answers the same not-found failure.
 */
export async function removeOrganizationExternalShare(
  user: CurrentCanopyApiUser,
  organizationExternalId: string,
  shareExternalId: string,
): Promise<void> {
  const membership = await requireExternalShareManager(
    user,
    organizationExternalId,
  );
  if (!isUuid(shareExternalId)) throw NOT_FOUND();
  const container = organizationContainers(membership.orgId);
  const surface = shareEventSurface(user);

  const revokeGrant = async (): Promise<boolean> => {
    const grant = await prisma.sharedContainerGrant.findFirst({
      where: { externalId: shareExternalId, audience: 'DIRECT', container },
      select: {
        recipientUserId: true,
        container: { select: { id: true, externalId: true } },
      },
    });
    if (!grant) return false;
    await revokeGrantRecord(
      user.id,
      grant.container.externalId,
      grant.container.id,
      grant.recipientUserId,
      surface,
      'REVOKED',
      true,
      shareExternalId,
    );
    return true;
  };

  if (await revokeGrant()) return;

  // A pending invitation. Lock it like the owner path does: if it is claimed
  // meanwhile it becomes a grant with the same id, which the retry removes.
  const invite = await prisma.$transaction(async (tx) => {
    const target = await tx.sharedContainerPendingInvite.findFirst({
      where: { externalId: shareExternalId, container },
      select: {
        id: true,
        container: { select: { id: true, externalId: true } },
      },
    });
    if (!target) return null;
    const [locked] = await tx.$queryRaw<Array<{ id: number }>>(Prisma.sql`
      SELECT id
      FROM shared_container_pending_invites
      WHERE id = ${target.id}
      FOR UPDATE
    `);
    if (!locked) return null;
    const deleted = await tx.sharedContainerPendingInvite.deleteMany({
      where: { id: target.id, externalId: shareExternalId },
    });
    return deleted.count > 0 ? target.container : null;
  });
  if (invite) {
    await recordShareEvent({
      entityType: 'SHARED_CONTAINER',
      eventType: 'REVOKED',
      surface,
      audience: 'DIRECT',
      entityExternalId: invite.externalId,
      sharedContainerId: invite.id,
      actorUserId: user.id,
      targetUserId: null,
    });
    return;
  }
  if (await revokeGrant()) return;

  // A share the recipient removed from their own list but can still restore.
  const dismissal = await prisma.sharedContainerDismissal.findFirst({
    where: { grantExternalId: shareExternalId, audience: 'DIRECT', container },
    select: {
      recipientUserId: true,
      container: { select: { id: true, externalId: true } },
    },
  });
  if (dismissal) {
    const deleted = await prisma.sharedContainerDismissal.deleteMany({
      where: {
        grantExternalId: shareExternalId,
        audience: 'DIRECT',
        container,
      },
    });
    if (deleted.count > 0) {
      await recordShareEvent({
        entityType: 'SHARED_CONTAINER',
        eventType: 'REVOKED',
        surface,
        audience: 'DIRECT',
        entityExternalId: dismissal.container.externalId,
        sharedContainerId: dismissal.container.id,
        actorUserId: user.id,
        targetUserId: dismissal.recipientUserId,
      });
      return;
    }
  }
  throw NOT_FOUND();
}
