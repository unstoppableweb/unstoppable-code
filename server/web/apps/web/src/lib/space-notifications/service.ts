import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  allowsSpaceNotification,
  notificationSpaceProvenanceSchema,
  SPACE_NOTIFICATION_SYNC_WINDOW_MS,
  type SpaceNotificationProducerSyncResult,
  type SyncProducerSpaceNotifications,
  spaceNotificationLevelSchema,
  spaceNotificationClassSchema,
  type NotificationSpaceProvenance,
  type SetSpaceNotificationPreference,
  type SpaceNotificationSnapshot,
  type SpaceNotificationTransition,
} from '@canopy/protocol/space-notifications';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { SPACE_NOTIFICATION_CLAIM_LEASE_MS } from './claim-lease';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import type { Prisma } from '../../../generated/client';

const logger = loggerFor('space-notifications');

export type NotificationPrincipal = Pick<
  CurrentAccountUser,
  | 'id'
  | 'externalId'
  | 'email'
  | 'organizationExternalIds'
  | 'organizationTeamExternalIds'
>;
export class SpaceNotificationError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly snapshot?: SpaceNotificationSnapshot,
  ) {
    super(message);
  }
}
function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function identityDigest(identity: string): string {
  return createHash('sha256').update(identity).digest('hex');
}

const desktopSourceIdentitySchema = z.tuple([
  z.number().int().positive(),
  z.literal('desktop'),
  notificationSpaceProvenanceSchema.shape.producerId,
  notificationSpaceProvenanceSchema.shape.workspaceId,
  notificationSpaceProvenanceSchema.shape.spaceId,
]);
export function desktopSpaceIdentity(
  userId: number,
  producerId: string,
  workspaceId: string,
  spaceId: string,
): string {
  return JSON.stringify([userId, 'desktop', producerId, workspaceId, spaceId]);
}
export async function lockNotificationRecipient(
  tx: Prisma.TransactionClient,
  userId: number,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(3616, ${userId})`;
}
export async function lockNotificationSpace(
  tx: Prisma.TransactionClient,
  spaceId: number,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(3615, ${spaceId})`;
}

export async function registerTelemetryNotificationSpace(
  tx: Prisma.TransactionClient,
  userId: number,
  worktreeId: number,
  provenance: NotificationSpaceProvenance,
): Promise<void> {
  if (!notificationSpaceProvenanceSchema.safeParse(provenance).success) return;
  const canonicalIdentity = desktopSpaceIdentity(
    userId,
    provenance.producerId,
    provenance.workspaceId,
    provenance.spaceId,
  );
  const canonicalKey = identityDigest(canonicalIdentity);
  const existing = await tx.notificationSpaceReplicaAlias.findUnique({
    where: { userId_worktreeId: { userId, worktreeId } },
    select: {
      notificationSpaceId: true,
      enforcementVersion: true,
      notificationSpace: { select: { canonicalKey: true } },
    },
  });
  if (
    existing?.notificationSpace.canonicalKey === canonicalKey &&
    existing.enforcementVersion === provenance.enforcementVersion
  )
    return;
  await tx.notificationSpace.createMany({
    data: [{ userId, family: 'desktop', canonicalKey, canonicalIdentity }],
    skipDuplicates: true,
  });
  const space = await tx.notificationSpace.findUnique({
    where: {
      userId_family_canonicalKey: { userId, family: 'desktop', canonicalKey },
    },
    select: { id: true, canonicalIdentity: true },
  });
  if (!space || space.canonicalIdentity !== canonicalIdentity) {
    logger.warn('Notification space identity collision; not registered', {
      userId,
      worktreeId,
    });
    return;
  }
  if (!existing) {
    await tx.notificationSpaceReplicaAlias.createMany({
      data: [
        {
          userId,
          worktreeId,
          notificationSpaceId: space.id,
          enforcementVersion: provenance.enforcementVersion,
        },
      ],
      skipDuplicates: true,
    });
    return;
  }
  if (existing.notificationSpaceId !== space.id) {
    logger.info('Notification space provenance changed; alias re-pointed', {
      userId,
      worktreeId,
    });
  }
  await tx.notificationSpaceReplicaAlias.update({
    where: { userId_worktreeId: { userId, worktreeId } },
    data: {
      notificationSpaceId: space.id,
      enforcementVersion: provenance.enforcementVersion,
    },
  });
}

function visibleWorktree(
  user: NotificationPrincipal,
): Prisma.WorktreeWhereInput {
  const owner: Prisma.WorktreeWhereInput = {
    OR: [
      { ownerType: 'USER', ownerUserId: user.id },
      {
        ownerType: 'ORGANIZATION',
        ownerOrganization: { externalId: { in: user.organizationExternalIds } },
      },
      {
        ownerType: 'TEAM',
        ownerOrganizationTeam: {
          externalId: { in: user.organizationTeamExternalIds },
          organization: { externalId: { in: user.organizationExternalIds } },
        },
      },
    ],
  };
  return {
    ...owner,
    workspace: {
      AND: [
        {
          OR: [
            { trackedBinding: null },
            {
              trackedBinding: {
                organization: {
                  externalId: { in: user.organizationExternalIds },
                },
              },
            },
          ],
        },
      ],
      OR: [
        { ownerType: 'USER', ownerUserId: user.id },
        {
          ownerType: 'ORGANIZATION',
          ownerOrganization: {
            externalId: { in: user.organizationExternalIds },
          },
        },
        {
          ownerType: 'TEAM',
          ownerOrganizationTeam: {
            externalId: { in: user.organizationTeamExternalIds },
            organization: { externalId: { in: user.organizationExternalIds } },
          },
        },
      ],
    },
  };
}
function accessibleSpace(
  user: NotificationPrincipal,
): Prisma.NotificationSpaceWhereInput {
  return {
    userId: user.id,
    OR: [
      { producerRegistered: true },
      { aliases: { some: { worktree: visibleWorktree(user) } } },
    ],
  };
}
async function requireSpace(
  tx: Prisma.TransactionClient,
  user: NotificationPrincipal,
  externalId: string,
): Promise<number> {
  const space = isUuid(externalId)
    ? await tx.notificationSpace.findFirst({
        where: { ...accessibleSpace(user), externalId },
        select: { id: true },
      })
    : null;
  if (!space)
    throw new SpaceNotificationError(404, 'Notification space not found');
  return space.id;
}
export function transitionDto(row: {
  revision: number;
  effectiveAt: Date;
  priorOverride: string | null;
  nextOverride: string | null;
}): SpaceNotificationTransition {
  return {
    revision: row.revision,
    effectiveAt: row.effectiveAt.toISOString(),
    priorOverride: spaceNotificationLevelSchema
      .nullable()
      .parse(row.priorOverride),
    nextOverride: spaceNotificationLevelSchema
      .nullable()
      .parse(row.nextOverride),
  };
}
async function snapshot(
  tx: Prisma.TransactionClient,
  id: number,
  afterRevision = 0,
): Promise<SpaceNotificationSnapshot> {
  const space = await tx.notificationSpace.findUniqueOrThrow({
    where: { id },
    include: { preference: true },
  });
  const rows = await tx.spaceNotificationPreferenceTransition.findMany({
    where: {
      notificationSpaceId: id,
      revision: { gt: afterRevision, lte: space.revision },
    },
    orderBy: { revision: 'asc' },
    take: 501,
  });
  const override = spaceNotificationLevelSchema
    .nullable()
    .parse(space.preference?.level ?? null);
  const page = rows.slice(0, 500);
  return {
    spaceId: space.externalId,
    revision: space.revision,
    override,
    effectiveLevel: override ?? 'all',
    writesEnabled: true,
    transitions: page.map(transitionDto),
    nextRevision: rows.length > 500 ? (page.at(-1)?.revision ?? null) : null,
  };
}
export async function getSpaceNotificationPolicy(
  user: NotificationPrincipal,
  externalId: string,
  afterRevision = 0,
): Promise<SpaceNotificationSnapshot> {
  return prisma.$transaction(
    async (tx) => {
      const id = await requireSpace(tx, user, externalId);
      return snapshot(tx, id, afterRevision);
    },
    { isolationLevel: 'RepeatableRead' },
  );
}
export async function listNotificationSpaces(
  user: NotificationPrincipal,
  afterId = 0,
): Promise<{
  spaces: { spaceId: string; revision: number }[];
  nextCursor: number | null;
}> {
  const rows = await prisma.notificationSpace.findMany({
    where: { ...accessibleSpace(user), id: { gt: afterId } },
    orderBy: { id: 'asc' },
    take: 101,
    select: { id: true, externalId: true, revision: true },
  });
  const page = rows.slice(0, 100);
  return {
    spaces: page.map((r) => ({ spaceId: r.externalId, revision: r.revision })),
    nextCursor: rows.length > 100 ? (page.at(-1)?.id ?? null) : null,
  };
}
export async function registerNotificationSpace(
  user: NotificationPrincipal,
  worktreeExternalId: string,
): Promise<SpaceNotificationSnapshot> {
  if (!isUuid(worktreeExternalId))
    throw new SpaceNotificationError(404, 'Notification space not found');
  return prisma.$transaction(async (tx) => {
    const worktree = await tx.worktree.findFirst({
      where: { ...visibleWorktree(user), externalId: worktreeExternalId },
      select: { id: true, createdByUserId: true },
    });
    if (!worktree)
      throw new SpaceNotificationError(404, 'Notification space not found');
    const source = await tx.notificationSpaceReplicaAlias.findUnique({
      where: {
        userId_worktreeId: {
          userId: worktree.createdByUserId,
          worktreeId: worktree.id,
        },
      },
      include: { notificationSpace: true },
    });
    if (!source)
      throw new SpaceNotificationError(404, 'Notification space not found');
    const stored = desktopSourceIdentitySchema.safeParse(
      parseJsonOrNull(source.notificationSpace.canonicalIdentity),
    );
    if (!stored.success)
      throw new SpaceNotificationError(404, 'Notification space not found');
    const [, ...sourceIdentity] = stored.data;
    const identity = JSON.stringify([user.id, ...sourceIdentity]);
    if (user.id !== worktree.createdByUserId) {
      await tx.notificationSpace.createMany({
        data: [
          {
            userId: user.id,
            family: source.notificationSpace.family,
            canonicalKey: identityDigest(identity),
            canonicalIdentity: identity,
          },
        ],
        skipDuplicates: true,
      });
    }
    const own =
      user.id === worktree.createdByUserId
        ? source.notificationSpace
        : await tx.notificationSpace.findUniqueOrThrow({
            where: {
              userId_family_canonicalKey: {
                userId: user.id,
                family: source.notificationSpace.family,
                canonicalKey: identityDigest(identity),
              },
            },
          });
    if (
      user.id !== worktree.createdByUserId &&
      own.canonicalIdentity !== identity
    )
      throw new SpaceNotificationError(
        409,
        'Notification space identity collision',
      );
    await tx.notificationSpaceReplicaAlias.createMany({
      data: [
        {
          userId: user.id,
          worktreeId: worktree.id,
          notificationSpaceId: own.id,
          enforcementVersion: source.enforcementVersion,
        },
      ],
      skipDuplicates: true,
    });
    await tx.notificationSpaceReplicaAlias.updateMany({
      where: {
        userId: user.id,
        worktreeId: worktree.id,
        notificationSpaceId: { not: own.id },
      },
      data: {
        notificationSpaceId: own.id,
        enforcementVersion: source.enforcementVersion,
      },
    });
    await lockNotificationSpace(tx, own.id);
    return snapshot(tx, own.id);
  });
}
export async function setSpaceNotificationPreference(
  user: NotificationPrincipal,
  externalId: string,
  input: SetSpaceNotificationPreference,
): Promise<SpaceNotificationSnapshot> {
  const override = input.override === 'all' ? null : input.override;
  return prisma.$transaction(async (tx) => {
    const id = await requireSpace(tx, user, externalId);
    await lockNotificationRecipient(tx, user.id);
    await lockNotificationSpace(tx, id);
    const current = await snapshot(tx, id);
    if (current.revision !== input.expectedRevision)
      throw new SpaceNotificationError(
        409,
        'Notification preference changed',
        current,
      );
    if (current.override === override) return current;
    const newlyForbidden = spaceNotificationClassSchema.options.filter(
      (eventClass) =>
        allowsSpaceNotification(current.override, eventClass) &&
        !allowsSpaceNotification(override, eventClass),
    );
    const inFlight =
      newlyForbidden.length === 0
        ? null
        : await tx.spaceNotificationEventDecision.findFirst({
            where: {
              notificationSpaceId: id,
              outcome: 'eligible',
              handoffState: 'CLAIMED',
              eventClass: { in: newlyForbidden },
              updatedAt: {
                gt: new Date(Date.now() - SPACE_NOTIFICATION_CLAIM_LEASE_MS),
              },
            },
            select: { id: true },
          });
    if (inFlight)
      throw new SpaceNotificationError(
        423,
        'Notification delivery is being reconciled',
        current,
      );

    const updated = await tx.notificationSpace.updateMany({
      where: { id, revision: input.expectedRevision },
      data: { revision: { increment: 1 } },
    });
    if (updated.count !== 1)
      throw new SpaceNotificationError(
        409,
        'Notification preference changed',
        await snapshot(tx, id),
      );
    if (override === null) {
      await tx.spaceNotificationPreference.deleteMany({
        where: { notificationSpaceId: id },
      });
    } else {
      await tx.spaceNotificationPreference.upsert({
        where: { notificationSpaceId: id },
        create: { notificationSpaceId: id, level: override },
        update: { level: override },
      });
    }
    const [clock] = await tx.$queryRaw<
      { effectiveAt: Date }[]
    >`SELECT clock_timestamp() AS "effectiveAt"`;
    if (!clock) throw new Error('Missing database clock');
    await tx.spaceNotificationPreferenceTransition.create({
      data: {
        notificationSpaceId: id,
        revision: current.revision + 1,
        priorOverride: current.override,
        nextOverride: override,
        effectiveAt: clock.effectiveAt,
      },
    });
    const forbidden = spaceNotificationClassSchema.options.filter(
      (eventClass) => {
        return !allowsSpaceNotification(override, eventClass);
      },
    );
    await tx.spaceNotificationEventDecision.updateMany({
      where: {
        notificationSpaceId: id,
        outcome: 'eligible',
        handoffState: { in: ['PENDING', 'CLAIMED'] },
        eventClass: { in: forbidden },
      },
      data: { outcome: 'cancelled' },
    });
    return snapshot(tx, id);
  });
}

const MAX_SPACES_PER_USER = 10_000;
const MAX_SYNC_TRANSITIONS_PER_SPACE = 100;

export async function syncProducerNotificationSpaces(
  user: NotificationPrincipal,
  producerId: string,
  input: SyncProducerSpaceNotifications,
): Promise<SpaceNotificationProducerSyncResult> {
  const producer =
    notificationSpaceProvenanceSchema.shape.producerId.parse(producerId);
  const sources = new Map<
    string,
    { identity: string; workspaceId: string; spaceId: string }
  >();
  for (const source of input.spaces) {
    const identity = desktopSpaceIdentity(
      user.id,
      producer,
      source.workspaceId,
      source.spaceId,
    );
    sources.set(identityDigest(identity), { identity, ...source });
  }
  const keys = [...sources.keys()];
  const [clock] = await prisma.$queryRaw<
    { now: Date }[]
  >`SELECT clock_timestamp() AS "now"`;
  if (!clock) throw new Error('Missing database clock');
  const since = new Date(
    clock.now.getTime() - SPACE_NOTIFICATION_SYNC_WINDOW_MS,
  );
  const result = (spaces: SpaceNotificationProducerSyncResult['spaces']) => ({
    serverTime: clock.now.toISOString(),
    transitionsSince: since.toISOString(),
    writesEnabled: true,
    spaces,
  });
  if (keys.length === 0) return result([]);
  const existing = await prisma.notificationSpace.findMany({
    where: { userId: user.id, family: 'desktop', canonicalKey: { in: keys } },
    select: { canonicalKey: true, producerRegistered: true },
  });
  const known = new Set(existing.map((row) => row.canonicalKey));
  const missing = [...sources].filter(([key]) => !known.has(key));
  if (missing.length > 0) {
    const registered = await prisma.notificationSpace.count({
      where: { userId: user.id },
    });
    const room = Math.max(0, MAX_SPACES_PER_USER - registered);
    if (room < missing.length)
      logger.warn('Notification space bound reached; registering what fits', {
        userId: user.id,
        registered,
        requested: missing.length,
      });
    await prisma.notificationSpace.createMany({
      data: missing.slice(0, room).map(([key, source]) => ({
        userId: user.id,
        family: 'desktop',
        canonicalKey: key,
        canonicalIdentity: source.identity,
        producerRegistered: true,
      })),
      skipDuplicates: true,
    });
  }
  if (existing.some((row) => !row.producerRegistered)) {
    await prisma.notificationSpace.updateMany({
      where: {
        userId: user.id,
        family: 'desktop',
        canonicalKey: { in: keys },
        producerRegistered: false,
      },
      data: { producerRegistered: true },
    });
  }
  const rows = await prisma.$transaction(
    (tx) =>
      tx.notificationSpace.findMany({
        where: {
          userId: user.id,
          family: 'desktop',
          canonicalKey: { in: keys },
        },
        include: {
          preference: true,
          transitions: {
            where: { effectiveAt: { gte: since } },
            orderBy: { revision: 'desc' },
            take: MAX_SYNC_TRANSITIONS_PER_SPACE,
          },
        },
      }),
    { isolationLevel: 'RepeatableRead' },
  );
  const byKey = new Map(rows.map((row) => [row.canonicalKey, row]));
  return result(
    keys.flatMap((key) => {
      const source = sources.get(key);
      const row = byKey.get(key);
      if (!source || !row) return [];
      if (row.canonicalIdentity !== source.identity) {
        logger.warn('Notification space identity collision; not answered', {
          userId: user.id,
        });
        return [];
      }
      const override = spaceNotificationLevelSchema
        .nullable()
        .parse(row.preference?.level ?? null);
      return [
        {
          workspaceId: source.workspaceId,
          spaceId: source.spaceId,
          policy: {
            spaceId: row.externalId,
            revision: row.revision,
            override,
            effectiveLevel: override ?? 'all',
            writesEnabled: true,
            transitions: [...row.transitions].reverse().map(transitionDto),
            nextRevision: null,
          },
        },
      ];
    }),
  );
}
