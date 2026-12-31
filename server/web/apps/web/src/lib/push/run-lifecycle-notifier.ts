import {
  withSpaceNotificationHandoff,
  type ScopedNotificationOccurrence,
} from '@/lib/space-notifications/delivery';
import type { FeedItem } from '@canopy/protocol';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { resolveActorInternalId } from '@/lib/feed/feed-service';
import {
  latestPullRequestStatus,
  pushGrouping,
  runPushCopy,
} from '@/lib/push/push-copy';
import { sendPushToUser } from '@/lib/push/push-service';
import { chatPushData } from '@/lib/push/chat-push-data';
import {
  applyCooldown,
  applyRateCeiling,
  ATTENTION_STALE_MS,
  CHAT_COOLDOWN_MS,
  classifyCandidate,
  COMPLETED_SWEEP_ATTEMPT_PREFIX,
  EMAIL_CLAIM_PREFIX,
  EMAIL_HOURLY_CEILING,
  PRESENCE_WINDOW_MS,
  type PushCategory,
  type PushSuppressionReason,
  USER_HOURLY_WINDOW_MS,
  usesChatCooldown,
} from '@/lib/push/push-policy';

const logger = loggerFor('run-lifecycle-notifier');

export interface RunLifecyclePush {
  userId: number;
  occurrence?: ScopedNotificationOccurrence;
  dedupeKey: string;
  legacyDedupeKeys?: readonly string[];
  category: PushCategory;
  clientWorktreeId: string;
  clientChatId: string;
  collapseKey?: string;
  androidTag?: string;
  title: string;
  subtitle?: string;
  body: string;
  data: Record<string, string>;
}

export type RunLifecyclePushOutcome =
  | { outcome: 'sent'; sent: number }
  | { outcome: 'suppressed'; reason: PushSuppressionReason };

type RunLifecycleHandoffOutcome =
  | RunLifecyclePushOutcome
  | { outcome: 'retryable_failure' };

export function formatRunDuration(durationMs: number): string {
  const totalSeconds = Math.round(durationMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

export async function sendRunLifecyclePush(
  push: RunLifecyclePush,
  now: Date = new Date(),
): Promise<RunLifecyclePushOutcome> {
  if (!push.occurrence) {
    const unscoped = await sendAdmittedRunLifecyclePush(push, now);
    if (unscoped.outcome === 'retryable_failure')
      throw new Error('retryable push delivery failure');
    return unscoped;
  }
  const eventClass =
    push.category === 'run_completed'
      ? 'routine'
      : push.category === 'run_failed'
        ? 'failure'
        : 'attention';
  const outcome = await withSpaceNotificationHandoff(
    push.userId,
    push.occurrence,
    eventClass,
    'push',
    'account',
    (spaceId) =>
      sendAdmittedRunLifecyclePush(
        spaceId
          ? {
              ...push,
              dedupeKey: `${push.category}:space:${spaceId}:${push.dedupeKey}`,
              legacyDedupeKeys: [
                ...(push.legacyDedupeKeys ?? []),
                push.dedupeKey,
              ],
              clientWorktreeId: spaceId,
            }
          : push,
        now,
        spaceId ? push.clientWorktreeId : undefined,
      ),
    (result) => result.outcome === 'sent',
  );
  if (outcome.held) return { outcome: 'suppressed', reason: outcome.reason };
  if (outcome.result.outcome === 'retryable_failure')
    throw new Error('retryable push delivery failure');
  return outcome.result;
}

async function releaseReservation(push: RunLifecyclePush): Promise<void> {
  try {
    await prisma.pushNotificationLog.deleteMany({
      where: { userId: push.userId, dedupeKey: push.dedupeKey },
    });
  } catch (error) {
    logger.warn('Run lifecycle push reservation release failed', {
      userId: push.userId,
      dedupeKey: push.dedupeKey,
      error,
    });
  }
}

async function sendAdmittedRunLifecyclePush(
  push: RunLifecyclePush,
  now: Date,
  legacyCooldownWorktreeId?: string,
): Promise<RunLifecycleHandoffOutcome> {
  const admission = await admitRunLifecyclePush(
    push,
    now,
    legacyCooldownWorktreeId,
  ).catch((error: unknown) => {
    logger.warn('Run lifecycle push admission failed', {
      userId: push.userId,
      dedupeKey: push.dedupeKey,
      error,
    });
    return null;
  });
  if (admission === null) return { outcome: 'retryable_failure' };

  if (!admission.admitted) {
    logger.info('Run lifecycle push suppressed', {
      userId: push.userId,
      dedupeKey: push.dedupeKey,
      category: push.category,
      suppressionReason: admission.reason,
    });
    return { outcome: 'suppressed', reason: admission.reason };
  }

  try {
    const result = await sendPushToUser(push.userId, {
      title: push.title,
      ...(push.subtitle === undefined ? {} : { subtitle: push.subtitle }),
      body: push.body,
      ...pushGrouping(
        legacyCooldownWorktreeId ?? push.clientWorktreeId,
        push.clientChatId,
        push.category !== 'run_completed',
      ),
      ...(push.collapseKey === undefined
        ? {}
        : { collapseKey: push.collapseKey }),
      ...(push.androidTag === undefined ? {} : { androidTag: push.androidTag }),
      data: push.data,
    });
    logger.info('Run lifecycle push send outcome', {
      userId: push.userId,
      dedupeKey: push.dedupeKey,
      category: push.category,
      suppressionReason: result.skipped ? 'delivery_skipped' : null,
      sent: result.sent,
      pruned: result.pruned,
      skipped: result.skipped,
      retryable: result.retryable === true,
    });
    if (result.retryable === true) {
      await releaseReservation(push);
      return { outcome: 'retryable_failure' };
    }
    if (result.skipped || result.sent === 0) {
      await releaseReservation(push);
      return { outcome: 'suppressed', reason: 'delivery_skipped' };
    }
    return { outcome: 'sent', sent: result.sent };
  } catch (error) {
    await releaseReservation(push);
    logger.warn('Run lifecycle push send failed', {
      userId: push.userId,
      dedupeKey: push.dedupeKey,
      category: push.category,
      error,
    });
    return { outcome: 'retryable_failure' };
  }
}

export async function notifyRunFailedItems(
  items: readonly FeedItem[],
  now: Date = new Date(),
): Promise<void> {
  for (const item of items) {
    if (item.type !== 'run_failed') {
      continue;
    }
    if (item.clientChatId === null) {
      continue;
    }
    const category = classifyCandidate({ terminalStatus: 'FAILURE' });
    if (category !== 'run_failed') {
      continue;
    }
    try {
      const actorExternalId = item.actor.userId;
      if (!actorExternalId || actorExternalId === 'unknown') {
        continue;
      }

      const userId = await resolveActorInternalId(actorExternalId);
      if (userId === null) {
        continue;
      }

      const context = item.worktreeId
        ? await prisma.worktree.findUnique({
            where: { externalId: item.worktreeId },
            select: {
              id: true,
              branchName: true,
              summary: true,
              sourceClientLocalId: true,
              sourceRelayDeviceId: true,
              userActiveAt: true,
              workspace: { select: { name: true } },
            },
          })
        : null;
      const activeAttention = context
        ? await prisma.chatAttentionState.findUnique({
            where: {
              worktreeId_clientChatId: {
                worktreeId: context.id,
                clientChatId: item.clientChatId,
              },
            },
            select: { state: true, updatedAt: true },
          })
        : null;
      const turnExternalId = item.id.startsWith('run_failed:')
        ? item.id.slice('run_failed:'.length)
        : '';
      const turn = turnExternalId
        ? await prisma.transcriptTurn.findUnique({
            where: { externalId: turnExternalId },
            select: {
              clientTurnId: true,
              completedAt: true,
              startedAt: true,
            },
          })
        : null;
      if (
        context?.userActiveAt &&
        context.userActiveAt > new Date(now.getTime() - PRESENCE_WINDOW_MS)
      ) {
        logger.info('Run lifecycle push suppressed', {
          userId,
          category,
          suppressionReason: 'presence',
        });
        continue;
      }
      if (
        activeAttention !== null &&
        activeAttention.state !== 'CLEAR' &&
        activeAttention.updatedAt >=
          new Date(now.getTime() - ATTENTION_STALE_MS) &&
        (turn?.startedAt === null ||
          turn?.startedAt === undefined ||
          activeAttention.updatedAt >= turn.startedAt)
      ) {
        logger.info('Run lifecycle push suppressed', {
          userId,
          category,
          suppressionReason: 'attention_active',
        });
        continue;
      }
      const copy = context
        ? runPushCopy({
            heading: 'Failed',
            projectName: context.workspace.name,
            worktreeSummary: context.summary,
            branchName: context.branchName,
            facts: [await latestPullRequestStatus(context.id)],
          })
        : { title: 'Agent run failed', body: item.label };
      const canonicalDedupeKey =
        context?.sourceClientLocalId && turn?.clientTurnId
          ? `run_failed:${context.sourceClientLocalId}:${turn.clientTurnId}`
          : item.id;
      await sendRunLifecyclePush(
        {
          userId,
          ...(item.worktreeId && context
            ? {
                occurrence: {
                  worktreeExternalId: item.worktreeId,
                  occurrenceId: `run_failed:${turn?.clientTurnId ?? (turnExternalId || item.id)}`,
                  occurredAt:
                    turn?.completedAt?.toISOString() ?? item.occurredAt,
                },
              }
            : {}),
          dedupeKey: canonicalDedupeKey,
          ...(canonicalDedupeKey !== item.id
            ? { legacyDedupeKeys: [item.id] }
            : {}),
          category,
          clientWorktreeId:
            context?.sourceClientLocalId ?? item.worktreeId ?? '',
          clientChatId: item.clientChatId,
          ...copy,
          data: chatPushData({
            type: 'run_failed',
            worktreeId: item.worktreeId ?? '',
            clientChatId: item.clientChatId ?? '',
            computerId: context?.sourceRelayDeviceId,
          }),
        },
        now,
      );
    } catch (error) {
      logger.error('Failed to send run_failed push notification', { error });
    }
  }
}

type RunLifecycleAdmission =
  | { admitted: true }
  | { admitted: false; reason: PushSuppressionReason };

async function admitRunLifecyclePush(
  push: RunLifecyclePush,
  now: Date,
  legacyCooldownWorktreeId: string | undefined,
): Promise<RunLifecycleAdmission> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(3195, ${push.userId})`;
    if (push.legacyDedupeKeys && push.legacyDedupeKeys.length > 0) {
      const legacyClaim = await tx.pushNotificationLog.findFirst({
        where: {
          userId: push.userId,
          dedupeKey: { in: [...push.legacyDedupeKeys] },
        },
        select: { id: true },
      });
      if (legacyClaim !== null) {
        return { admitted: false as const, reason: 'dedupe_claimed' as const };
      }
    }
    const reservation = await tx.pushNotificationLog.createMany({
      data: [
        {
          userId: push.userId,
          dedupeKey: push.dedupeKey,
          category: push.category,
          clientWorktreeId: push.clientWorktreeId,
          clientChatId: push.clientChatId,
          createdAt: now,
        },
      ],
      skipDuplicates: true,
    });
    if (reservation.count !== 1) {
      return { admitted: false as const, reason: 'dedupe_claimed' as const };
    }

    const [recentSameCategory, recentPushCount] = await Promise.all([
      usesChatCooldown(push.category)
        ? tx.pushNotificationLog.findFirst({
            where: {
              userId: push.userId,
              clientWorktreeId: legacyCooldownWorktreeId
                ? {
                    in: [push.clientWorktreeId, legacyCooldownWorktreeId],
                  }
                : push.clientWorktreeId,
              clientChatId: push.clientChatId,
              category: push.category,
              dedupeKey: { not: push.dedupeKey },
              createdAt: { gt: new Date(now.getTime() - CHAT_COOLDOWN_MS) },
            },
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true },
          })
        : null,
      tx.pushNotificationLog.count({
        where: {
          userId: push.userId,
          dedupeKey: { not: push.dedupeKey },
          NOT: [
            { dedupeKey: { startsWith: COMPLETED_SWEEP_ATTEMPT_PREFIX } },
            { dedupeKey: { startsWith: EMAIL_CLAIM_PREFIX } },
          ],
          createdAt: { gte: new Date(now.getTime() - USER_HOURLY_WINDOW_MS) },
        },
      }),
    ]);
    const suppression =
      applyCooldown(recentSameCategory?.createdAt ?? null, now) ??
      applyRateCeiling(recentPushCount, push.category);
    if (suppression !== null) {
      await tx.pushNotificationLog.deleteMany({
        where: { userId: push.userId, dedupeKey: push.dedupeKey },
      });
      return { admitted: false as const, reason: suppression };
    }
    return { admitted: true as const };
  });
}

export async function admitRunLifecycleEmail(
  claim: Pick<
    RunLifecyclePush,
    'userId' | 'dedupeKey' | 'category' | 'clientWorktreeId' | 'clientChatId'
  >,
  now: Date = new Date(),
): Promise<boolean> {
  const dedupeKey = `${EMAIL_CLAIM_PREFIX}${claim.dedupeKey}`;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(3195, ${claim.userId})`;
    const reservation = await tx.pushNotificationLog.createMany({
      data: [
        {
          userId: claim.userId,
          dedupeKey,
          category: claim.category,
          clientWorktreeId: claim.clientWorktreeId,
          clientChatId: claim.clientChatId,
          createdAt: now,
        },
      ],
      skipDuplicates: true,
    });
    if (reservation.count !== 1) return false;
    const recent = await tx.pushNotificationLog.count({
      where: {
        userId: claim.userId,
        dedupeKey: { startsWith: EMAIL_CLAIM_PREFIX, not: dedupeKey },
        createdAt: { gte: new Date(now.getTime() - USER_HOURLY_WINDOW_MS) },
      },
    });
    if (recent < EMAIL_HOURLY_CEILING) return true;
    await tx.pushNotificationLog.deleteMany({
      where: { userId: claim.userId, dedupeKey },
    });
    return false;
  });
}
