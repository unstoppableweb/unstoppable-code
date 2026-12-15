import type { Prisma } from '../../../generated/client';
import type {
  SharedContainerOwnerDepartureNotice,
  SharedContainerOwnerDepartureReason,
} from '@canopy/protocol/shared-containers';
import { SHARED_CONTAINER_OWNER_DEPARTURE_NOT_FOUND_ERROR_CODE } from '@canopy/protocol/shared-containers';
import { prisma } from '@/lib/prisma';
import { SharedContainerServiceError } from './shared-container-errors';
import { cloudChatOwnerUserWhere } from './cloud-chat-eligibility';
import { organizationSharingPolicyAllowsRecipient } from './sharing-policy';
import { SHARED_CONTAINER_OWNER_DEPARTURE_RETENTION_MS } from './shared-container-retention';

function snapshotText(
  value: string | null | undefined,
  fallback: string,
): string {
  return [...(value?.trim() || fallback)].slice(0, 256).join('');
}

/** Must run before any grant/container/membership cleanup, on its transaction. */
export async function recordSharedContainerOwnerDeparture(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: number;
    ownerUserId: number;
    reason: SharedContainerOwnerDepartureReason;
  },
): Promise<number> {
  const membership = await tx.organizationUser.findUnique({
    where: {
      organizationId_userId: {
        organizationId: input.organizationId,
        userId: input.ownerUserId,
      },
    },
    select: { nameOverride: true, user: { select: { name: true } } },
  });
  if (!membership) return 0;
  const config = await tx.organizationConfig.findUnique({
    where: { organizationId: input.organizationId },
    select: {
      allowExternalContainerSharing: true,
      enforceMemberDataSharing: true,
      enforceSyncTranscripts: true,
      enforceSyncPlans: true,
      enforceSyncMetadata: true,
      enforceSyncSummaries: true,
    },
  });
  if (!organizationSharingPolicyAllowsRecipient(config, false)) return 0;
  const directAllowed = organizationSharingPolicyAllowsRecipient(config, true);
  const containers = await tx.sharedContainer.findMany({
    where: {
      organizationId: input.organizationId,
      ownerUserId: input.ownerUserId,
      OR: [
        // Live shares (CAN-10166) end with the owner's membership instead.
        { containerType: { in: ['CODE_WORKTREE', 'COWORK_WORK_ENTRY'] } },
        {
          containerType: 'CLOUD_CHAT',
          ownerMembership: { is: { user: cloudChatOwnerUserWhere() } },
          cloudChat: {
            provisioningState: 'READY',
            archivedAt: null,
            purgedAt: null,
            workspace: { archivedAt: null, purgedAt: null },
          },
        },
      ],
    },
    select: {
      externalId: true,
      containerType: true,
      title: true,
      cloudChat: { select: { externalId: true, title: true } },
      grants: {
        where: {
          capabilities: { has: 'VIEW' },
          recipientUser: { status: 'ACTIVE', isAnonymous: false },
        },
        select: { recipientUserId: true, audience: true },
      },
      dismissals: { select: { recipientUserId: true } },
    },
  });
  const accountName = snapshotText(membership.user.name, 'Former member');
  const organizationName = snapshotText(membership.nameOverride, accountName);
  const data = containers.flatMap((container) => {
    const excluded = new Set([
      input.ownerUserId,
      ...container.dismissals.map((row) => row.recipientUserId),
    ]);
    const recipients = new Map<number, string>();
    for (const { recipientUserId, audience } of container.grants) {
      if (recipientUserId === null || excluded.has(recipientUserId)) continue;
      // Organization grants have a membership FK. Direct shares use the
      // owner's account name, as in the live share summary.
      if (audience === 'ORGANIZATION') {
        recipients.set(recipientUserId, organizationName);
      } else if (
        container.containerType !== 'CLOUD_CHAT' &&
        directAllowed &&
        !recipients.has(recipientUserId)
      ) {
        recipients.set(recipientUserId, accountName);
      }
    }
    return Array.from(recipients, ([recipientUserId, ownerName]) => ({
      recipientUserId,
      organizationId: input.organizationId,
      containerExternalId: container.externalId,
      containerType: container.containerType,
      cloudChatExternalId: container.cloudChat?.externalId ?? null,
      title: snapshotText(
        container.cloudChat?.title,
        snapshotText(container.title, 'Shared container'),
      ),
      ownerName,
      reason: input.reason,
    }));
  });
  if (data.length === 0) return 0;
  return (
    await tx.sharedContainerOwnerDepartureNotice.createMany({
      data,
      skipDuplicates: true,
    })
  ).count;
}

/** Recipient ownership survives organization membership and Teams availability. */
export async function listSharedContainerOwnerDepartures(
  user: { id: number },
  options: {
    organizationId?: string;
    surface: 'desktop' | 'account';
    now?: Date;
  },
): Promise<SharedContainerOwnerDepartureNotice[]> {
  const rows = await prisma.sharedContainerOwnerDepartureNotice.findMany({
    where: {
      recipientUserId: user.id,
      ...(options.organizationId
        ? { organization: { externalId: options.organizationId } }
        : {}),
      ...(options.surface === 'desktop'
        ? { containerType: { in: ['CODE_WORKTREE', 'COWORK_WORK_ENTRY'] } }
        : { containerType: { notIn: ['LIVE_WORKTREE', 'LIVE_COWORK_ENTRY'] } }),
      createdAt: {
        gte: new Date(
          (options.now?.getTime() ?? Date.now()) -
            SHARED_CONTAINER_OWNER_DEPARTURE_RETENTION_MS,
        ),
      },
    },
    select: {
      externalId: true,
      organization: { select: { externalId: true } },
      containerExternalId: true,
      containerType: true,
      cloudChatExternalId: true,
      title: true,
      ownerName: true,
      reason: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: 'desc' }, { externalId: 'desc' }],
  });
  return rows
    .flatMap(({ containerType, ...row }) =>
      containerType === 'LIVE_WORKTREE' || containerType === 'LIVE_COWORK_ENTRY'
        ? []
        : [{ ...row, containerType }],
    )
    .map((row) => ({
      id: row.externalId,
      organizationId: row.organization.externalId,
      containerId: row.containerExternalId,
      containerType: row.containerType,
      ...(row.cloudChatExternalId
        ? { cloudChatId: row.cloudChatExternalId }
        : {}),
      title: row.title,
      ownerName: row.ownerName,
      reason: row.reason,
      createdAt: row.createdAt.toISOString(),
    }));
}

export async function dismissSharedContainerOwnerDeparture(
  user: { id: number },
  noticeId: string,
): Promise<void> {
  const result = await prisma.sharedContainerOwnerDepartureNotice.deleteMany({
    where: { externalId: noticeId, recipientUserId: user.id },
  });
  if (result.count === 0)
    throw new SharedContainerServiceError(
      404,
      'Owner departure notice not found',
      SHARED_CONTAINER_OWNER_DEPARTURE_NOT_FOUND_ERROR_CODE,
    );
}

/** One bounded batch per sweep, including dry runs. hasMore conservatively means a full batch. */
export async function pruneExpiredOwnerDepartureNotices(
  options: { batchSize?: number; dryRun?: boolean; now?: Date } = {},
): Promise<{ deleted: number; hasMore: boolean }> {
  const requested = options.batchSize ?? 100;
  const batchSize = Number.isFinite(requested)
    ? Math.min(500, Math.max(1, Math.trunc(requested)))
    : 100;
  const where = {
    createdAt: {
      lt: new Date(
        (options.now?.getTime() ?? Date.now()) -
          SHARED_CONTAINER_OWNER_DEPARTURE_RETENTION_MS,
      ),
    },
  };
  const rows = await prisma.sharedContainerOwnerDepartureNotice.findMany({
    where,
    select: { id: true },
    orderBy: [{ createdAt: 'asc' }, { externalId: 'asc' }],
    take: batchSize,
  });
  const deleted =
    options.dryRun || rows.length === 0
      ? 0
      : (
          await prisma.sharedContainerOwnerDepartureNotice.deleteMany({
            where: { ...where, id: { in: rows.map((row) => row.id) } },
          })
        ).count;
  return { deleted, hasMore: rows.length === batchSize };
}
