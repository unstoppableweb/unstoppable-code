import {
  evaluateSpaceNotification,
  type SpaceNotificationTransition,
  type SpaceNotificationClass,
} from '@canopy/protocol/space-notifications';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import type { Prisma } from '../../../generated/client';
import {
  identityDigest,
  lockNotificationRecipient,
  lockNotificationSpace,
  transitionDto,
} from './service';

const logger = loggerFor('space-notifications');

export interface ScopedNotificationOccurrence {
  worktreeExternalId: string;
  occurrenceId: string;
  occurredAt: string;
  revision?: number;
}
type HoldReason =
  | 'space_policy'
  | 'space_unresolved'
  | 'handoff_uncertain'
  | 'dedupe_claimed';
export type SpaceDeliveryResult<T> =
  | {
      held: true;
      reason: HoldReason;
    }
  | { held: false; result: T };

function previousDecisionGate(
  existing: {
    occurrenceIdentity: string;
    eventClass: string;
    handoffState: string;
    outcome?: string;
  } | null,
  identity: string,
  eventClass: SpaceNotificationClass,
): HoldReason | null {
  if (!existing) return null;
  if (
    existing.occurrenceIdentity !== identity ||
    existing.eventClass !== eventClass
  )
    throw new Error('Notification occurrence identity collision');
  if (existing.outcome !== undefined && existing.outcome !== 'eligible')
    return 'space_policy';
  if (existing.handoffState === 'HANDED_OFF') return 'dedupe_claimed';
  if (existing.handoffState === 'PENDING') return null;
  logger.warn('Holding a notification whose earlier handoff is uncertain', {
    eventClass,
  });
  return 'handoff_uncertain';
}

async function relevantTransitions(
  tx: Prisma.TransactionClient,
  notificationSpaceId: number,
  eventClass: SpaceNotificationClass,
  revision: number | null,
  occurredAt: Date,
): Promise<SpaceNotificationTransition[]> {
  const forbidden = eventClass === 'routine' ? ['mute', 'attention'] : ['mute'];
  const atOccurrence = await tx.spaceNotificationPreferenceTransition.findFirst(
    {
      where:
        revision === null
          ? { notificationSpaceId, effectiveAt: { lte: occurredAt } }
          : { notificationSpaceId, revision: { lte: revision } },
      orderBy: { revision: 'desc' },
    },
  );
  const restriction = await tx.spaceNotificationPreferenceTransition.findFirst({
    where: {
      notificationSpaceId,
      nextOverride: { in: forbidden },
      ...(revision === null
        ? { effectiveAt: { gte: occurredAt } }
        : { revision: { gt: revision } }),
    },
    orderBy: { revision: 'asc' },
  });
  return [atOccurrence, restriction].flatMap((row) =>
    row ? [transitionDto(row)] : [],
  );
}

export function normalizedOccurrenceTime(occurredAt: string, now: Date): Date {
  const parsed = new Date(occurredAt);
  return Number.isNaN(parsed.getTime()) || parsed.getTime() > now.getTime()
    ? now
    : parsed;
}

interface NotificationOwner {
  ownerType: string;
  ownerUserId: number | null;
  ownerOrganizationId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationTeam: { organizationId: number } | null;
}
interface NotificationActor {
  id: number;
  status: string;
  organizationUsers: { organizationId: number }[];
  organizationTeamUsers: { organizationTeamId: number }[];
}
function canReadOwner(
  user: NotificationActor,
  owner: NotificationOwner,
): boolean {
  if (user.status !== 'ACTIVE') return false;
  switch (owner.ownerType) {
    case 'USER':
      return owner.ownerUserId === user.id;
    case 'ORGANIZATION':
      return user.organizationUsers.some(
        (m) => m.organizationId === owner.ownerOrganizationId,
      );
    case 'TEAM':
      return (
        user.organizationTeamUsers.some(
          (m) => m.organizationTeamId === owner.ownerOrganizationTeamId,
        ) &&
        user.organizationUsers.some(
          (m) =>
            m.organizationId === owner.ownerOrganizationTeam?.organizationId,
        )
      );
    default:
      return false;
  }
}
async function canReadSource(
  tx: Prisma.TransactionClient,
  userId: number,
  externalId: string,
): Promise<boolean> {
  if (!isUuid(externalId)) return false;
  const [user, worktree] = await Promise.all([
    tx.user.findUnique({
      where: { id: userId },
      // personal-org-memberships: authorization -- Delivery revalidates resource ownership against all memberships.
      include: { organizationUsers: true, organizationTeamUsers: true },
    }),
    tx.worktree.findUnique({
      where: { externalId },
      include: {
        ownerOrganizationTeam: true,
        workspace: {
          include: { ownerOrganizationTeam: true, trackedBinding: true },
        },
      },
    }),
  ]);
  if (
    !user ||
    !worktree ||
    !canReadOwner(user, worktree) ||
    !canReadOwner(user, worktree.workspace)
  )
    return false;
  const organizationId = worktree.workspace.trackedBinding?.organizationId;
  return (
    organizationId === undefined ||
    user.organizationUsers.some((m) => m.organizationId === organizationId)
  );
}

async function legacyDefaultIsSafe(
  tx: Prisma.TransactionClient,
  userId: number,
  externalId: string,
): Promise<boolean> {
  return canReadSource(tx, userId, externalId);
}

async function observedHandoff<T>(
  handoff: () => Promise<T>,
  channel: string,
): Promise<T> {
  try {
    return await handoff();
  } catch (error) {
    logger.error('Notification handoff threw; its claim is kept unsent', {
      channel,
      error,
    });
    throw error;
  }
}

async function recordHandoffOutcome(write: () => Promise<unknown>) {
  try {
    await write();
  } catch (error) {
    logger.warn('Notification handoff outcome was not recorded', { error });
  }
}

async function withLegacyHandoff<T>(
  userId: number,
  occurrence: ScopedNotificationOccurrence,
  eventClass: SpaceNotificationClass,
  channel: 'push' | 'desktop' | 'toast',
  target: string,
  handoff: (canonicalSpaceId?: string) => Promise<T>,
  delivered: (result: T) => boolean,
): Promise<SpaceDeliveryResult<T>> {
  const occurrenceIdentity = JSON.stringify([
    userId,
    occurrence.worktreeExternalId,
    occurrence.occurrenceId,
    channel,
    target,
  ]);
  const occurrenceKey = identityDigest(occurrenceIdentity);
  const where = { userId_occurrenceKey: { userId, occurrenceKey } };
  const claim = await prisma.$transaction(async (tx) => {
    await lockNotificationRecipient(tx, userId);
    const mapped = await tx.notificationSpaceReplicaAlias.findFirst({
      where: {
        userId,
        worktree: { externalId: occurrence.worktreeExternalId },
      },
      select: { id: true },
    });
    if (mapped) return 'space_remapped' as const;
    if (!(await legacyDefaultIsSafe(tx, userId, occurrence.worktreeExternalId)))
      return 'space_unresolved' as const;
    const existing = await tx.notificationRecipientHandoff.findUnique({
      where,
    });
    const priorOutcome = previousDecisionGate(
      existing,
      occurrenceIdentity,
      eventClass,
    );
    if (priorOutcome) return priorOutcome;
    await tx.notificationRecipientHandoff.upsert({
      where,
      create: {
        userId,
        occurrenceKey,
        occurrenceIdentity,
        eventClass,
        occurredAt: normalizedOccurrenceTime(occurrence.occurredAt, new Date()),
        handoffState: 'CLAIMED',
      },
      update: { handoffState: 'CLAIMED' },
    });
    return null;
  });
  if (claim === 'space_remapped')
    return withSpaceNotificationHandoff(
      userId,
      occurrence,
      eventClass,
      channel,
      target,
      handoff,
      delivered,
      true,
    );
  if (claim) return { held: true, reason: claim };
  const result = await observedHandoff(() => handoff(), channel);
  await recordHandoffOutcome(() =>
    prisma.notificationRecipientHandoff.update({
      where,
      data: { handoffState: delivered(result) ? 'HANDED_OFF' : 'PENDING' },
    }),
  );
  return { held: false, result };
}

export async function withSpaceNotificationHandoff<T>(
  userId: number,
  occurrence: ScopedNotificationOccurrence,
  eventClass: SpaceNotificationClass,
  channel: 'push' | 'desktop' | 'toast',
  target: string,
  handoff: (canonicalSpaceId?: string) => Promise<T>,
  delivered: (result: T) => boolean,
  remapped = false,
): Promise<SpaceDeliveryResult<T>> {
  if (!occurrence.occurrenceId || !target || target.length > 64) {
    return { held: true, reason: 'space_unresolved' };
  }
  const occurredAt = normalizedOccurrenceTime(
    occurrence.occurredAt,
    new Date(),
  );
  const alias = await prisma.notificationSpaceReplicaAlias.findFirst({
    where: { userId, worktree: { externalId: occurrence.worktreeExternalId } },
    include: {
      worktree: {
        include: {
          ownerOrganizationTeam: true,
          workspace: {
            include: { ownerOrganizationTeam: true, trackedBinding: true },
          },
        },
      },
      notificationSpace: {
        include: {
          user: {
            // personal-org-memberships: authorization -- Delivery revalidates resource ownership against all memberships.
            include: { organizationUsers: true, organizationTeamUsers: true },
          },
        },
      },
    },
  });
  if (!alias && remapped) return { held: true, reason: 'space_unresolved' };
  if (!alias)
    return withLegacyHandoff(
      userId,
      occurrence,
      eventClass,
      channel,
      target,
      handoff,
      delivered,
    );
  const user = alias.notificationSpace.user;
  const sourceOrganizationId =
    alias.worktree.workspace.trackedBinding?.organizationId;
  if (
    sourceOrganizationId !== undefined &&
    !user.organizationUsers.some(
      (m) => m.organizationId === sourceOrganizationId,
    )
  )
    return { held: true, reason: 'space_unresolved' };
  if (
    user.status !== 'ACTIVE' ||
    !canReadOwner(user, alias.worktree) ||
    !canReadOwner(user, alias.worktree.workspace)
  )
    return { held: true, reason: 'space_unresolved' };
  const id = alias.notificationSpaceId;
  const occurrenceIdentity = JSON.stringify([
    alias.notificationSpace.canonicalIdentity,
    occurrence.occurrenceId,
  ]);
  const occurrenceKey = identityDigest(occurrenceIdentity);
  const where = {
    notificationSpaceId_occurrenceKey_channel_target: {
      notificationSpaceId: id,
      occurrenceKey,
      channel,
      target,
    },
  };
  const claim = await prisma.$transaction(async (tx) => {
    await lockNotificationRecipient(tx, userId);
    await lockNotificationSpace(tx, id);
    const currentAlias = await tx.notificationSpaceReplicaAlias.findFirst({
      where: {
        userId,
        worktree: { externalId: occurrence.worktreeExternalId },
      },
      select: { notificationSpaceId: true },
    });
    if (currentAlias?.notificationSpaceId !== id)
      return 'space_remapped' as const;
    const replicas = await tx.notificationSpaceReplicaAlias.findMany({
      where: { userId, notificationSpaceId: id },
      select: { worktree: { select: { externalId: true } } },
    });
    const replicaIds = new Set([
      occurrence.worktreeExternalId,
      ...replicas.map((replica) => replica.worktree.externalId),
    ]);
    const legacyIdentities = new Map<string, string>();
    for (const replicaId of replicaIds) {
      const identity = JSON.stringify([
        userId,
        replicaId,
        occurrence.occurrenceId,
        channel,
        target,
      ]);
      legacyIdentities.set(identityDigest(identity), identity);
    }
    const legacyReceipts = await tx.notificationRecipientHandoff.findMany({
      where: {
        userId,
        occurrenceKey: { in: [...legacyIdentities.keys()] },
      },
    });
    for (const legacy of legacyReceipts) {
      const legacyIdentity = legacyIdentities.get(legacy.occurrenceKey);
      if (legacyIdentity === undefined)
        throw new Error('Notification occurrence identity collision');
      const legacyOutcome = previousDecisionGate(
        legacy,
        legacyIdentity,
        eventClass,
      );
      if (legacyOutcome) return legacyOutcome;
    }
    const current = await tx.notificationSpace.findUniqueOrThrow({
      where: { id },
      select: { revision: true },
    });
    if (
      occurrence.revision !== undefined &&
      (!Number.isInteger(occurrence.revision) ||
        occurrence.revision < 0 ||
        occurrence.revision > current.revision)
    )
      return 'space_unresolved' as const;
    const existing = await tx.spaceNotificationEventDecision.findUnique({
      where,
    });
    const priorOutcome = previousDecisionGate(
      existing,
      occurrenceIdentity,
      eventClass,
    );
    if (priorOutcome) return priorOutcome;
    const transitions = await relevantTransitions(
      tx,
      id,
      eventClass,
      existing ? existing.occurrenceRevision : (occurrence.revision ?? null),
      existing ? existing.occurredAt : occurredAt,
    );
    const outcome = evaluateSpaceNotification(
      eventClass,
      existing
        ? {
            occurredAt: existing.occurredAt.toISOString(),
            ...(existing.occurrenceRevision === null
              ? {}
              : { revision: existing.occurrenceRevision }),
          }
        : {
            occurredAt: occurredAt.toISOString(),
            ...(occurrence.revision === undefined
              ? {}
              : { revision: occurrence.revision }),
          },
      transitions,
    );
    const claimed = outcome === 'eligible' ? { handoffState: 'CLAIMED' } : {};
    if (existing) {
      await tx.spaceNotificationEventDecision.update({
        where: { id: existing.id },
        data: { outcome, ...claimed },
      });
    } else {
      await tx.spaceNotificationEventDecision.create({
        data: {
          notificationSpaceId: id,
          occurrenceKey,
          occurrenceIdentity,
          eventClass,
          occurredAt,
          occurrenceRevision: occurrence.revision,
          channel,
          target,
          outcome,
          ...claimed,
        },
      });
    }
    return outcome === 'eligible' ? null : ('space_policy' as const);
  });
  if (claim === 'space_remapped' && !remapped)
    return withSpaceNotificationHandoff(
      userId,
      occurrence,
      eventClass,
      channel,
      target,
      handoff,
      delivered,
      true,
    );
  if (claim === 'space_remapped')
    return { held: true, reason: 'space_unresolved' };
  if (claim !== null) return { held: true, reason: claim };
  const result = await observedHandoff(
    () => handoff(alias.notificationSpace.externalId),
    channel,
  );
  await recordHandoffOutcome(() =>
    prisma.spaceNotificationEventDecision.update({
      where,
      data: { handoffState: delivered(result) ? 'HANDED_OFF' : 'PENDING' },
    }),
  );
  return { held: false, result };
}
