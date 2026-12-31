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
const MAX_TERMINAL_KILLS = 50;
const TERMINAL_KILLS_WAIT_MS = 10_000;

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
  const chatFeedPruned = await pruneCloudChatFeed(MAX_ROWS * 10);
  await endSweptTerminals();
  await prisma.webCoreTerminalSignOut.deleteMany({
    where: { signedOutAt: { lt: new Date(Date.now() - SIGN_OUT_KEPT_MS) } },
  });
  return {
    evicted,
    deleted,
    idempotencyExpired,
    chatFeedPruned,
    artifactUploadObjectsDeleted: await sweepWebCoreArtifactUploads(MAX_ROWS),
  };
}

const MAX_REBUILDS = 3;

export async function resumeDueRebuilds(deadlineMs: number): Promise<number> {
  let resumed = 0;
  const run = (async (): Promise<void> => {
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
    log.warn('cloud worktree rebuild sweep failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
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
