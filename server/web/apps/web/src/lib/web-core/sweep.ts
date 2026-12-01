// ---------------------------------------------------------------------------
// Web core sweep (CAN-4155), run by the web-core-sweep CronJob.
//
// Evicts leases past their TTL (with the eviction push, as a call on their
// connection would), deletes connections past their lifetime, expired
// idempotency records, expired chat feed batches and artifact uploads past
// their hour (CAN-6108), and kills the cloud terminals of a browser session
// that ended without a sign-out release, gone or expired (CAN-6549), in
// bounded batches; the next run picks up what one run leaves. The route also
// runs `resumeDueRebuilds` beside its turn-end sweep.
// ---------------------------------------------------------------------------

import 'server-only';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { selectDueCloudWorktreeRecoveries } from '@/lib/cloud/cloud-worktree-reconcile';
import { sweepWebCoreArtifactUploads } from '@/lib/web-core/artifact-uploads';
import { pruneCloudChatFeed } from '@/lib/web-core/chat-feed';
import { evictWebCoreLease } from '@/lib/web-core/connections';
import { sweepWebCoreIdempotency } from '@/lib/web-core/idempotency';
import { loggerFor } from '@/lib/logger';
import {
  endRecordedTerminals,
  endedSessions,
  unclaimed,
} from '@/lib/web-core/terminals';

const MAX_ROWS = 100;
/** Each is a Core kill, which waits out the shell's grace. */
const MAX_TERMINAL_KILLS = 50;
/**
 * How long a run waits on its terminal kills: the maintenance route starts
 * its turn-end effects (billing, branch renames, watchers) within 20 s of its
 * start, and a session preparation can wait Core's 60 s.
 */
const TERMINAL_KILLS_WAIT_MS = 10_000;

/** How long a sign-out keeps fencing the session's terminal creates. */
const SIGN_OUT_KEPT_MS = 86_400_000;

const log = loggerFor('web-core/sweep');

export async function sweepWebCore(): Promise<{
  evicted: number;
  deleted: number;
  idempotencyExpired: number;
  chatFeedPruned: number;
  artifactUploadObjectsDeleted: number;
}> {
  const lapsed = await prisma.webCoreClientLease.findMany({
    where: { endedAt: null, expiresAt: { lte: new Date() } },
    select: { id: true, connectionId: true },
    take: MAX_ROWS,
  });
  let evicted = 0;
  for (const candidate of lapsed) {
    const ended = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`
        SELECT "id" FROM "web_core_connections"
        WHERE "id" = ${candidate.connectionId}
        FOR UPDATE
      `);
      // Judged after the lock: a call may have renewed, released or moved it.
      const now = new Date();
      const lease = await tx.webCoreClientLease.findUnique({
        where: { id: candidate.id },
      });
      if (
        !lease ||
        lease.endedAt !== null ||
        lease.expiresAt > now ||
        lease.connectionId !== candidate.connectionId
      )
        return false;
      await evictWebCoreLease(tx, lease, now);
      return true;
    });
    if (ended) evicted += 1;
  }
  const expired = await prisma.webCoreConnection.findMany({
    where: { expiresAt: { lte: new Date() } },
    select: { id: true },
    take: MAX_ROWS,
  });
  const { count: deleted } = await prisma.webCoreConnection.deleteMany({
    where: {
      id: { in: expired.map(({ id }) => id) },
      expiresAt: { lte: new Date() },
    },
  });
  const idempotencyExpired = await sweepWebCoreIdempotency(MAX_ROWS);
  // Batches are many and small: a run takes more of them.
  const chatFeedPruned = await pruneCloudChatFeed(MAX_ROWS * 10);
  await endSweptTerminals();
  // A day outlasts any create still in flight at its sign-out (CAN-6549);
  // the app clock's skew is seconds against it. shortcut: no index on
  // signed_out_at, so this scans a day of sign-outs; index it if that grows.
  await prisma.webCoreTerminalSignOut.deleteMany({
    where: { signedOutAt: { lt: new Date(Date.now() - SIGN_OUT_KEPT_MS) } },
  });
  return {
    evicted,
    deleted,
    idempotencyExpired,
    chatFeedPruned,
    // Last: the bucket, after the database work.
    artifactUploadObjectsDeleted: await sweepWebCoreArtifactUploads(MAX_ROWS),
  };
}

/** Rebuilds one run resumes, least recently advanced first. */
const MAX_REBUILDS = 3;

/**
 * Advances the cloud worktree rebuilds due now (REG-3022 C3), until
 * `deadlineMs`, and answers how many it resumed. A rebuild whose Core create
 * outlived its request (Core answers in about 22 s, the request waits 15 s)
 * asks to be replayed in 5 s, which only the usage-sync cron did, every 20
 * minutes. It selects as the cron's jobs step does, so a block waiting for
 * the user, a held lease or a backed-off job is left out before the limit.
 * Each resume still takes the worktree's one job lease, so it never advances
 * a job the cron or a request holds: that one answers pending.
 */
export async function resumeDueRebuilds(deadlineMs: number): Promise<number> {
  let resumed = 0;
  const run = (async (): Promise<void> => {
    // Loaded lazily: the worktree service brings Core and GitHub clients.
    const { resumeCloudWorktreeRecovery } =
      await import('@/lib/cloud/cloud-worktrees');
    const due = await selectDueCloudWorktreeRecoveries(
      new Date(),
      MAX_REBUILDS,
    );
    for (const id of due) {
      if (Date.now() >= deadlineMs) return;
      await resumeCloudWorktreeRecovery(id, { deadlineMs }).then(
        () => {
          resumed += 1;
        },
        (error: unknown) => {
          log.warn('cloud worktree rebuild not resumed', {
            worktreeId: id,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
    }
  })().catch((error: unknown) => {
    // Caught here: the run may outlive the race below.
    log.warn('cloud worktree rebuild sweep failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  // Waited on until the deadline only: a slow selection, or a Core call in
  // flight under its lease, finishes in the background, so the route still
  // answers in time.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    run,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, deadlineMs - Date.now()));
    }),
  ]);
  clearTimeout(timer);
  return resumed;
}

/**
 * Kills the cloud terminals of sessions that ended without a sign-out
 * release, least recently tried first (a refused kill goes behind), waiting
 * on them at most `TERMINAL_KILLS_WAIT_MS`: a stalled session preparation or
 * kill must not hold the route's turn-end effects. The rest finish in the
 * background, each under its own claim on its row.
 */
async function endSweptTerminals(): Promise<void> {
  const now = new Date();
  const shells = await prisma.webCoreTerminal.findMany({
    where: {
      AND: [unclaimed(now), { OR: endedSessions(now) }],
    },
    orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
    take: MAX_TERMINAL_KILLS,
    select: {
      terminalId: true,
      chatId: true,
      coreAgentSessionId: true,
      userId: true,
    },
  });
  if (shells.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    endRecordedTerminals(shells).catch((error: unknown) => {
      log.warn('cloud terminal kills failed', { error });
    }),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, TERMINAL_KILLS_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
}
