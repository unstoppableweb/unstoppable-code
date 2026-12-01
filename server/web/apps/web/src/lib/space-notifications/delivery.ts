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
  /** The producer's original occurrence time, clamped to first receipt. */
  occurredAt: string;
  /** Optional server-issued ordering; when present it resolves equal-time
   * transitions exactly. Producers without it are ordered by time. */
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
  // An earlier send's outcome is unknown, so it is never retried. Log it so a
  // silently dropped notification is observable.
  logger.warn('Holding a notification whose earlier handoff is uncertain', {
    eventClass,
  });
  return 'handoff_uncertain';
}

/** At most two indexed transition lookups are needed for policy: the state at
 * occurrence and the first restriction at or after it. Server revision
 * evidence orders exactly; otherwise the persisted occurrence time is
 * compared with each transition's database effective time. */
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

/** Producer clocks may run ahead of the server. An occurrence never dates
 * later than its first receipt, so a fast clock cannot place old work after
 * a restriction. A slow clock can only place work earlier, which errs toward
 * silence: work just after a restriction may be cancelled by it, and work
 * just after an unmute may be dated inside the muted interval and suppressed.
 * Both are bounded by the producer's skew; neither ever replays old work. */
export function normalizedOccurrenceTime(occurredAt: string, now: Date): Date {
  const parsed = new Date(occurredAt);
  // An unparseable producer time is dated at receipt rather than held, so
  // delivery still follows the space's current choice.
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

/** A source without registered provenance (an older desktop build) has no
 * saved space preference to honor, so it keeps today's default delivery
 * while the viewer can still read it. */
async function legacyDefaultIsSafe(
  tx: Prisma.TransactionClient,
  userId: number,
  externalId: string,
): Promise<boolean> {
  return canReadSource(tx, userId, externalId);
}

/** Runs the provider handoff. A throw keeps the committed claim as a
 * no-replay tombstone, so that occurrence is never delivered; log it at
 * error level so the drop is observable, then rethrow to the caller. */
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

/** Records the provider outcome after the send. Best-effort: the send has
 * already happened, so a failed write is logged rather than reported as a
 * failed delivery. The committed claim then stays as a no-replay tombstone,
 * which can drop a retry but never duplicates a push. */
async function recordHandoffOutcome(write: () => Promise<unknown>) {
  try {
    await write();
  } catch (error) {
    logger.warn('Notification handoff outcome was not recorded', { error });
  }
}

/** Missing source mapping does not create a guessed canonical space: an
 * unregistered (older) source keeps default delivery, deduplicated by a
 * durable per-recipient receipt that later canonical registration honors. */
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
  // At most one hop: the space path won't send it back here.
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
  // Provider I/O runs outside any transaction; the committed claim is the
  // fence. A throw leaves the claim in place as a no-replay tombstone.
  const result = await observedHandoff(() => handoff(), channel);
  await recordHandoffOutcome(() =>
    prisma.notificationRecipientHandoff.update({
      where,
      data: { handoffState: delivered(result) ? 'HANDED_OFF' : 'PENDING' },
    }),
  );
  return { held: false, result };
}

/** Per-channel durable claim committed before provider I/O, so a crash or
 * unknown provider outcome cannot replay. Passing policy is never stored as
 * a delivered provider receipt. */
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
  // Normalized once at first receipt and persisted with the decision, so a
  // retry, upload or restart never re-dates the occurrence.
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
  // An alias that vanished after a remap is unresolved rather than another
  // hop, so the legacy and space paths cannot call each other indefinitely.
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
    // Resolve legacy receipts and commit claims under the same recipient
    // fence, so registration cannot split one occurrence across both paths.
    await lockNotificationRecipient(tx, userId);
    await lockNotificationSpace(tx, id);
    // The alias was read before the locks; a concurrent registration may
    // have re-pointed it. Re-resolve once rather than claim the wrong space.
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
  // Provider I/O runs outside any transaction. The committed claim fences
  // preference changes while it is live (see `claim-lease.ts`),
  // so a mute cannot be acknowledged mid-send. A throw leaves the claim in
  // place: once its lease lapses it is a no-replay tombstone, never a retry.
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
