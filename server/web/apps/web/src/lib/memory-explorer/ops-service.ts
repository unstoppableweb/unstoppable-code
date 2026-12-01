import {
  MEMORY_CONSTANTS,
  type MemoryConfigSnapshot,
} from '@canopy/memory-engine';
import {
  decryptSecret,
  type EncryptionEnv,
} from '@/lib/crypto/envelope-encryption';
import { getMemoryConfig } from '@/lib/memory/config';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
} from '@/lib/pagination/keyset-cursor';
import { clampPageLimit } from '@/lib/pagination/page-limit';
import { prisma } from '@/lib/prisma';
import type {
  ExplorerIngestJob,
  ExplorerIngestJobStatus,
  ExplorerSearchLogEntry,
} from './types';

const INGEST_STATUSES: readonly ExplorerIngestJobStatus[] = [
  'PENDING',
  'RUNNING',
  'DONE',
  'FAILED',
  'DEAD',
];
const DEFAULT_OPS_LIMIT = 30;
const MAX_OPS_LIMIT = 100;

function blankStatusCounts(): Record<ExplorerIngestJobStatus, number> {
  return {
    PENDING: 0,
    RUNNING: 0,
    DONE: 0,
    FAILED: 0,
    DEAD: 0,
  };
}

export async function listIngestJobs(
  organizationId: number,
  opts: {
    status?: ExplorerIngestJobStatus;
    cursor?: string;
    limit?: number;
  } = {},
): Promise<{
  jobs: ExplorerIngestJob[];
  counts: Record<ExplorerIngestJobStatus, number>;
  nextCursor: string | null;
}> {
  const limit = clampPageLimit(opts.limit, DEFAULT_OPS_LIMIT, MAX_OPS_LIMIT);
  const cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;
  const [rows, grouped] = await Promise.all([
    prisma.memoryIngestJob.findMany({
      where: {
        organizationId,
        ...(opts.status === undefined ? {} : { status: opts.status }),
        ...(cursor === null
          ? {}
          : {
              OR: [
                { createdAt: { lt: new Date(cursor.ts) } },
                {
                  createdAt: new Date(cursor.ts),
                  id: { lt: cursor.id },
                },
              ],
            }),
      },
      select: {
        id: true,
        status: true,
        attempts: true,
        notBefore: true,
        lockedBy: true,
        lockedAt: true,
        lastHeartbeatAt: true,
        lastError: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    }),
    prisma.memoryIngestJob.groupBy({
      by: ['status'],
      where: { organizationId },
      _count: { _all: true },
    }),
  ]);
  const counts = blankStatusCounts();
  for (const status of INGEST_STATUSES) {
    counts[status] =
      grouped.find((entry) => entry.status === status)?._count._all ?? 0;
  }
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const staleBefore = Date.now() - MEMORY_CONSTANTS.STALE_RUNNING_MS;

  return {
    jobs: page.map((row) => ({
      id: row.id,
      status: row.status,
      attempts: row.attempts,
      notBefore: row.notBefore.toISOString(),
      lockedBy: row.lockedBy,
      lockedAt: row.lockedAt?.toISOString() ?? null,
      lastHeartbeatAt: row.lastHeartbeatAt?.toISOString() ?? null,
      heartbeatStale:
        row.status === 'RUNNING' &&
        (row.lastHeartbeatAt === null ||
          row.lastHeartbeatAt.getTime() < staleBefore),
      lastError: row.lastError,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    counts,
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeKeysetCursor({
            ts: last.createdAt.toISOString(),
            id: last.id,
          })
        : null,
  };
}

export async function listSearchLog(
  organizationId: number,
  opts: { cursor?: string; limit?: number } = {},
  env: EncryptionEnv = process.env,
): Promise<{
  entries: ExplorerSearchLogEntry[];
  nextCursor: string | null;
}> {
  const limit = clampPageLimit(opts.limit, DEFAULT_OPS_LIMIT, MAX_OPS_LIMIT);
  const cursor = opts.cursor ? decodeKeysetCursor(opts.cursor) : null;
  const rows = await prisma.memorySearchLog.findMany({
    where: {
      organizationId,
      ...(cursor === null
        ? {}
        : {
            OR: [
              { createdAt: { lt: new Date(cursor.ts) } },
              {
                createdAt: new Date(cursor.ts),
                id: { lt: cursor.id },
              },
            ],
          }),
    },
    select: {
      id: true,
      userId: true,
      queryTextEncrypted: true,
      queryKeyVersion: true,
      topScores: true,
      injectedFactIds: true,
      gatePassed: true,
      truncated: true,
      latencyMs: true,
      createdAt: true,
      user: {
        select: {
          externalId: true,
          name: true,
          email: true,
        },
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
  });
  const page = rows.slice(0, limit);
  const factIds = [...new Set(page.flatMap((row) => row.injectedFactIds))];
  const facts =
    factIds.length === 0
      ? []
      : await prisma.memoryFact.findMany({
          where: { organizationId, id: { in: factIds } },
          select: { id: true, factText: true },
        });
  const factById = new Map(facts.map((fact) => [fact.id, fact]));
  const entries = page.map((row): ExplorerSearchLogEntry => {
    let query: string | null = null;
    let queryDecryptFailed = false;
    try {
      query = decryptSecret(
        row.queryTextEncrypted,
        `v${row.queryKeyVersion}`,
        `memory-search-log:v1:${organizationId}:${row.userId}`,
        env,
      );
    } catch {
      queryDecryptFailed = true;
    }
    return {
      id: row.id,
      query,
      queryDecryptFailed,
      topScores: row.topScores,
      injectedFacts: row.injectedFactIds.flatMap((id) => {
        const fact = factById.get(id);
        return fact === undefined ? [] : [fact];
      }),
      gatePassed: row.gatePassed,
      truncated: row.truncated,
      latencyMs: row.latencyMs,
      createdAt: row.createdAt.toISOString(),
      user: {
        id: row.user.externalId,
        name: row.user.name,
        email: row.user.email,
      },
    };
  });
  const last = page[page.length - 1];
  return {
    entries,
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeKeysetCursor({
            ts: last.createdAt.toISOString(),
            id: last.id,
          })
        : null,
  };
}

export async function getConfigSnapshot(
  organizationId: number,
): Promise<MemoryConfigSnapshot> {
  return getMemoryConfig(organizationId);
}
