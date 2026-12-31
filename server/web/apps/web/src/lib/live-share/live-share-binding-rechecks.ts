import 'server-only';
import { DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS } from '@canopy/protocol/device-relay';
import { readDatabaseTimeMs } from '@/lib/device-relay/revocations';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { classifyDatabaseAvailabilityError } from '@/lib/prisma-resilience';
import { LIVE_SHARE_CONTAINER_TYPES } from './container-types';
import { lockLiveShareOwner } from './live-share-owner-lock';
import { liveShareWorkspaceStands } from './live-share-workspace-owner';

const log = loggerFor('live-share/binding');

export const LIVE_SHARE_BINDING_RECHECK_BATCH = 100;
export const LIVE_SHARE_BINDING_RECHECK_BUDGET_MS = Math.min(
  2_000,
  DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS / 2,
);
export const LIVE_SHARE_BINDING_RECHECK_MIN_SLICE_MS = Math.min(
  500,
  LIVE_SHARE_BINDING_RECHECK_BUDGET_MS / 4,
);
export const LIVE_SHARE_BINDING_RECHECK_BACKOFF_MIN_SLICE_MS =
  LIVE_SHARE_BINDING_RECHECK_BUDGET_MS / 2;
const DATABASE_LIMIT_MARGIN_MS = 250;
export const LIVE_SHARE_BINDING_RECHECK_FIRST_RETRY_MS = 30_000;
export const LIVE_SHARE_BINDING_RECHECK_MAX_RETRY_MS = 10 * 60_000;

const TIMED_OUT = Symbol('timed out');

type DueRechecks = {
  readonly now: number;
  readonly readAt: number;
  readonly queued: readonly QueuedRecheck[];
};

type QueuedRecheck = {
  readonly id: number;
  readonly containerId: number;
  readonly version: number;
  readonly failedAttempts: number;
};

export async function processLiveShareBindingRechecks(
  options: { readonly viewerUserId?: number } = {},
): Promise<void> {
  const deadline = performance.now() + LIVE_SHARE_BINDING_RECHECK_BUDGET_MS;
  const left = (): number => deadline - performance.now();
  let due: DueRechecks;
  try {
    const read = await withinBudget(
      readDueRechecks(options.viewerUserId),
      left(),
    );
    if (read === TIMED_OUT) {
      log.warn('Live share binding rechecks could not be read in time');
      return;
    }
    due = read;
  } catch (error) {
    log.warn('Live share binding rechecks could not be read', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return;
  }
  for (const [index, recheck] of due.queued.entries()) {
    const budgetMs = left();
    if (budgetMs < LIVE_SHARE_BINDING_RECHECK_MIN_SLICE_MS) {
      log.info('Live share binding rechecks ran out of time', {
        deferred: due.queued.length - index,
      });
      return;
    }
    let reason: string;
    try {
      const done = await withinBudget(
        recheckLiveShare(recheck, budgetMs),
        budgetMs,
      );
      if (done !== TIMED_OUT) continue;
      if (budgetMs < LIVE_SHARE_BINDING_RECHECK_BACKOFF_MIN_SLICE_MS) {
        log.info('Live share binding rechecks ran out of time', {
          deferred: due.queued.length - index,
        });
        return;
      }
      reason = 'TimedOut';
    } catch (error) {
      const classification = classifyDatabaseAvailabilityError(error);
      if (classification !== undefined) {
        log.warn('Live share binding rechecks stopped: database unavailable', {
          containerId: recheck.containerId,
          classification,
        });
        return;
      }
      reason = error instanceof Error ? error.name : typeof error;
    }
    const failedAt = due.now + (performance.now() - due.readAt);
    await withinBudget(backOffRecheck(recheck, failedAt, reason), left());
  }
}

async function readDueRechecks(
  viewerUserId: number | undefined,
): Promise<DueRechecks> {
  const now = await readDatabaseTimeMs();
  const readAt = performance.now();
  const queued = await prisma.liveShareBindingRecheck.findMany({
    where: {
      OR: [{ retryAt: null }, { retryAt: { lte: new Date(now) } }],
      ...(viewerUserId === undefined
        ? {}
        : {
            container: {
              grants: { some: { recipientUserId: viewerUserId } },
            },
          }),
    },
    orderBy: [{ retryAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
    take: LIVE_SHARE_BINDING_RECHECK_BATCH,
    select: {
      id: true,
      containerId: true,
      version: true,
      failedAttempts: true,
    },
  });
  return { now, readAt, queued };
}

async function recheckLiveShare(
  recheck: QueuedRecheck,
  budgetMs: number,
): Promise<void> {
  const limitMs = Math.ceil(Math.max(0, budgetMs)) + DATABASE_LIMIT_MARGIN_MS;
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(limitMs)}, true)`;
      const share = await tx.sharedContainer.findFirst({
        where: {
          id: recheck.containerId,
          containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] },
        },
        select: {
          id: true,
          ownerUserId: true,
          organizationId: true,
          hostWorkspaceId: true,
        },
      });
      if (share !== null) await lockLiveShareOwner(tx, share.ownerUserId);
      const taken = await tx.liveShareBindingRecheck.deleteMany({
        where: { id: recheck.id },
      });
      if (share === null || taken.count === 0) return;
      if (await liveShareWorkspaceStands(share, tx)) return;
      await tx.sharedContainerGrant.deleteMany({
        where: { containerId: share.id },
      });
      await tx.sharedContainerPendingInvite.deleteMany({
        where: { containerId: share.id },
      });
      await tx.liveShareAudience.deleteMany({
        where: { containerId: share.id },
      });
    },
    { maxWait: limitMs, timeout: limitMs },
  );
}

async function backOffRecheck(
  recheck: QueuedRecheck,
  failedAt: number,
  reason: string,
): Promise<void> {
  const failedAttempts = recheck.failedAttempts + 1;
  const retryInMs = Math.min(
    LIVE_SHARE_BINDING_RECHECK_FIRST_RETRY_MS * 2 ** (failedAttempts - 1),
    LIVE_SHARE_BINDING_RECHECK_MAX_RETRY_MS,
  );
  log.warn('Live share binding recheck failed', {
    containerId: recheck.containerId,
    failedAttempts,
    retryInMs,
    errorName: reason,
  });
  try {
    await prisma.liveShareBindingRecheck.updateMany({
      where: { id: recheck.id, version: recheck.version },
      data: { failedAttempts, retryAt: new Date(failedAt + retryInMs) },
    });
  } catch (error) {
    log.warn('Live share binding recheck could not be put off', {
      containerId: recheck.containerId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

async function withinBudget<T>(
  work: Promise<T>,
  ms: number,
): Promise<T | typeof TIMED_OUT> {
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, ms), TIMED_OUT);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
