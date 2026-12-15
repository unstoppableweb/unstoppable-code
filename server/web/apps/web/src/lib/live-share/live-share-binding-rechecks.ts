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

/** Due shares one call rechecks; the rest wait for the next. */
export const LIVE_SHARE_BINDING_RECHECK_BATCH = 100;
/**
 * Wall-clock limit on one call's rechecks, the queue read included (CAN-10197).
 * The relay's pull runs them before its first page, which the relay gives
 * `DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS`; a first page past that fails
 * the relay's whole cycle, explicit removals included. Rechecks left over
 * wait for the next call.
 */
export const LIVE_SHARE_BINDING_RECHECK_BUDGET_MS = Math.min(
  2_000,
  DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS / 2,
);
/**
 * A recheck isn't started with less of the budget left than this; the shares
 * not started stay due for the next call, with no backoff.
 */
export const LIVE_SHARE_BINDING_RECHECK_MIN_SLICE_MS = Math.min(
  500,
  LIVE_SHARE_BINDING_RECHECK_BUDGET_MS / 4,
);
/**
 * A recheck that runs out of time is backed off only if it had at least this
 * much of the budget. A timeout can't tell the share's fault from the pool's
 * or the owner lock's, so a share isn't penalized for its place in line.
 */
export const LIVE_SHARE_BINDING_RECHECK_BACKOFF_MIN_SLICE_MS =
  LIVE_SHARE_BINDING_RECHECK_BUDGET_MS / 2;
/**
 * The database's own limits on a recheck (connection wait, transaction and
 * each statement) run this much past the caller's, so the caller always
 * gives up first and decides what a timeout means; the work then rolls back.
 */
const DATABASE_LIMIT_MARGIN_MS = 250;
/**
 * A recheck that fails or runs out of time is due again after this long,
 * doubling with each failure in a row up to the maximum, so it never holds
 * the front of the queue. A new binding change makes it due at once.
 */
export const LIVE_SHARE_BINDING_RECHECK_FIRST_RETRY_MS = 30_000;
export const LIVE_SHARE_BINDING_RECHECK_MAX_RETRY_MS = 10 * 60_000;

const TIMED_OUT = Symbol('timed out');

type DueRechecks = {
  /** Database time when the queue was read, and the local clock then. */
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

/**
 * Rechecks live shares whose workspace binding changed (CAN-10177). Triggers
 * on `workspace_instances` and `tracked_workspaces` queue every live share
 * of the owner on a changed workspace, whatever changed it. Each queued share
 * is rederived from its owner's binding now (D28); one that no longer stands
 * loses every grant and pending invite, and the grant delete trigger records
 * each revocation for the relay, which closes the viewers' sockets on its
 * next pull. A share that still stands keeps its people.
 *
 * Runs at the start of every relay revocation pull, before the revocations
 * are read, and on a viewer's own list read for the shares they hold (so a
 * relay that isn't pulling still can't leave a share listed). Never throws
 * and never runs past `LIVE_SHARE_BINDING_RECHECK_BUDGET_MS`. A recheck that
 * fails or runs out of time is logged and backed off, and stays queued;
 * shares not reached, and those reached while the database is unreachable,
 * stay due with no backoff.
 */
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
      // The rest stay due, and the budget is spent either way.
      if (budgetMs < LIVE_SHARE_BINDING_RECHECK_BACKOFF_MIN_SLICE_MS) {
        log.info('Live share binding rechecks ran out of time', {
          deferred: due.queued.length - index,
        });
        return;
      }
      reason = 'TimedOut';
    } catch (error) {
      // An outage isn't the share's doing: it stays due, and so does the rest.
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
    // A recheck that ran out of time holds its row until its transaction
    // rolls back, which its own database limits bound;
    // this write lands then, without holding up the caller. If it commits
    // instead, the row is gone and the write changes nothing.
    const failedAt = due.now + (performance.now() - due.readAt);
    await withinBudget(backOffRecheck(recheck, failedAt, reason), left());
  }
}

/**
 * Due rechecks, those that never failed first (in queue order), then retries
 * by when they fell due. New binding changes go ahead of retries; they come
 * only from binding writes, and a retry that waits is still refused at mint.
 */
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

/**
 * One queued share, under its owner's lock so an add or claim can't land
 * between the derivation and the revocation. The queue row is taken in the
 * same transaction, so a failure leaves it queued, and a change committed
 * after this derivation queues the share again. The transaction, its wait
 * for a connection and each statement (the owner's lock included) are each
 * limited to the budget plus a margin, so a recheck the caller stopped
 * waiting for rolls back soon after.
 */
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
      // Gone with its share, or another call took it.
      if (share === null || taken.count === 0) return;
      if (await liveShareWorkspaceStands(share, tx)) return;
      await tx.sharedContainerGrant.deleteMany({
        where: { containerId: share.id },
      });
      await tx.sharedContainerPendingInvite.deleteMany({
        where: { containerId: share.id },
      });
    },
    { maxWait: limitMs, timeout: limitMs },
  );
}

/**
 * Logs a failed recheck and puts it off from when it failed. A share queued
 * again since it was read (its row touched by a newer binding change) stays
 * due now.
 */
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

/**
 * The work's outcome, or `TIMED_OUT` once `ms` pass. Work given up on keeps
 * running; its later failure is already accounted for by the caller, so it
 * is not reported again.
 */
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
