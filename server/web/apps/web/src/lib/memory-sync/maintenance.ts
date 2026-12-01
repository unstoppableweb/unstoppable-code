import { MEMORY_SYNC_RETENTION } from '@canopy/protocol/memory-sync';
import { loggerFor, type WebLogger } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { withholdMemoryNoteLocked } from './note-store';
import { pruneMemorySyncRateWindows } from './rate-window';
import { publishMemoryScopeSignal } from './realtime';
import {
  listMemoryScopesForRetention,
  sweepMemoryScopeRetention,
} from './retention-store';
import {
  appendMemoryChange,
  lockMemoryScopeById,
  MEMORY_SCOPE_TRANSACTION,
} from './scope-store';

/*
 * Memory sync maintenance (CAN-5184, contract sections 10.4, 14.2 and 19),
 * run by the memory worker: the daily D19 retention sweep, paged through
 * every scope one transaction at a time, with tombstone and rate window
 * cleanup; the D17 sweep, which withholds pending user-scope notes whose
 * origin organization now blocks personal memory sync, in suspended scopes
 * too; and the operator's per-scope suspension switch. Logs carry counts
 * only.
 */

const logger = loggerFor('memory-sync-maintenance');
const DAY_MS = 24 * 60 * 60_000;
const RETENTION_PAGE = 100;
const WITHHOLD_BATCH = 500;
const WITHHOLD_BATCHES_MAX = 20;

export interface MemorySyncPassOptions {
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
  readonly logger?: Pick<WebLogger, 'info' | 'warn'>;
}

export interface MemorySyncRetentionPassResult {
  readonly scopes: number;
  readonly failedScopes: number;
  readonly revisions: number;
  readonly documentVersions: number;
  readonly notes: number;
  readonly changes: number;
  readonly usageCounters: number;
  readonly scopesPurged: number;
  readonly tombstones: number;
  readonly rateWindows: number;
}

/** Applies D19 retention to every scope, a page of scope IDs at a time. */
export async function runMemorySyncRetentionPass(
  options: MemorySyncPassOptions = {},
): Promise<MemorySyncRetentionPassResult> {
  const log = options.logger ?? logger;
  const now = (options.now ?? (() => new Date()))();
  const totals = {
    scopes: 0,
    failedScopes: 0,
    revisions: 0,
    documentVersions: 0,
    notes: 0,
    changes: 0,
    usageCounters: 0,
    scopesPurged: 0,
    tombstones: 0,
    rateWindows: 0,
  };
  let afterId = 0;
  for (;;) {
    if (options.signal?.aborted) break;
    const ids = await listMemoryScopesForRetention({
      afterId,
      limit: RETENTION_PAGE,
    });
    for (const scopeRowId of ids) {
      if (options.signal?.aborted) break;
      try {
        const swept = await sweepMemoryScopeRetention({ scopeRowId, now });
        totals.scopes += 1;
        if (swept === null) continue;
        totals.revisions += swept.revisions;
        totals.documentVersions += swept.documentVersions;
        totals.notes += swept.notes;
        totals.changes += swept.changes;
        totals.usageCounters += swept.usageCounters;
        if (swept.scopePurged) totals.scopesPurged += 1;
      } catch (error) {
        totals.failedScopes += 1;
        log.warn('memory_sync.retention.scope_failed', {
          error,
        });
      }
    }
    if (ids.length < RETENTION_PAGE) break;
    afterId = ids.at(-1) ?? afterId;
  }
  const tombstones = await prisma.memoryScopeTombstone.deleteMany({
    where: {
      deletedAt: {
        lt: new Date(
          now.getTime() - MEMORY_SYNC_RETENTION.historyDays * DAY_MS,
        ),
      },
    },
  });
  totals.tombstones = tombstones.count;
  totals.rateWindows = await pruneMemorySyncRateWindows(now);
  log.info('memory_sync.retention.pass', totals);
  return totals;
}

async function blockedOrganizationExternalIds(): Promise<string[]> {
  const rows = await prisma.organizationConfig.findMany({
    where: { personalMemoryOriginSync: 'BLOCKED' },
    select: { organization: { select: { externalId: true } } },
  });
  return rows.map((row) => row.organization.externalId);
}

/**
 * Withholds one scope's notes under its lock, suspended or not; how many it
 * withheld and the feed cursor after them.
 */
async function withholdScopeNotes(
  scopeRowId: number,
  noteIds: readonly string[],
  now: Date,
): Promise<{
  userId: number;
  scopeId: string;
  seq: bigint;
  withheld: number;
} | null> {
  return prisma.$transaction(async (tx) => {
    const scope = await lockMemoryScopeById(tx, scopeRowId);
    if (scope === null) return null;
    let withheld = 0;
    for (const noteId of noteIds) {
      const closed = await withholdMemoryNoteLocked(tx, scope, noteId, now);
      if (closed.changed) withheld += 1;
    }
    if (withheld === 0) return null;
    const head = await tx.memoryScope.findUniqueOrThrow({
      where: { id: scopeRowId },
      select: { changeSeq: true },
    });
    return {
      userId: scope.userId,
      scopeId: scope.externalId,
      seq: head.changeSeq,
      withheld,
    };
  }, MEMORY_SCOPE_TRANSACTION);
}

/**
 * The D17 sweep: pending user-scope notes saved in a project of an
 * organization that now blocks personal memory sync become `withheld`, and
 * their scopes' devices are nudged. A suspended scope is swept too, since it
 * keeps serving snapshots and changes. The saving device keeps its copy as a
 * local-only note; documents already consolidated are left as they are.
 */
export async function runMemorySyncOriginPolicyPass(
  options: MemorySyncPassOptions = {},
): Promise<{ readonly withheld: number; readonly scopes: number }> {
  const log = options.logger ?? logger;
  const now = (options.now ?? (() => new Date()))();
  const blocked = await blockedOrganizationExternalIds();
  let withheld = 0;
  const nudged = new Map<string, { userId: number; seq: bigint }>();
  if (blocked.length > 0) {
    for (let batch = 0; batch < WITHHOLD_BATCHES_MAX; batch += 1) {
      if (options.signal?.aborted) break;
      const notes = await prisma.memoryNote.findMany({
        where: {
          state: 'PENDING',
          originOrganizationId: { in: blocked },
          memoryScope: { kind: 'USER' },
        },
        orderBy: { id: 'asc' },
        take: WITHHOLD_BATCH,
        select: { externalId: true, memoryScopeId: true },
      });
      if (notes.length === 0) break;
      const byScope = new Map<number, string[]>();
      for (const note of notes) {
        byScope.set(note.memoryScopeId, [
          ...(byScope.get(note.memoryScopeId) ?? []),
          note.externalId,
        ]);
      }
      for (const [scopeRowId, noteIds] of byScope) {
        const result = await withholdScopeNotes(scopeRowId, noteIds, now);
        if (result === null) continue;
        withheld += result.withheld;
        nudged.set(result.scopeId, { userId: result.userId, seq: result.seq });
      }
      if (notes.length < WITHHOLD_BATCH) break;
    }
  }
  for (const [scopeId, head] of nudged) {
    await publishMemoryScopeSignal({
      userId: head.userId,
      scopeId,
      seq: head.seq,
      reason: 'changed',
      at: now,
    });
  }
  log.info('memory_sync.origin_policy.pass', {
    blockedOrganizations: blocked.length,
    withheld,
    scopes: nudged.size,
  });
  return { withheld, scopes: nudged.size };
}

/**
 * The per-scope kill switch, for an operator: a suspended scope refuses
 * writes with a retryable 503 and keeps serving reads. Devices learn of it
 * through a `scope_updated` feed entry.
 */
export async function setMemoryScopeSuspension(input: {
  readonly scopeId: string;
  readonly suspended: boolean;
  readonly reason: string | null;
  readonly now?: Date;
}): Promise<{ readonly found: boolean; readonly changed: boolean }> {
  const now = input.now ?? new Date();
  const row = await prisma.memoryScope.findUnique({
    where: { externalId: input.scopeId },
    select: { id: true },
  });
  if (row === null) return { found: false, changed: false };
  const result = await prisma.$transaction(async (tx) => {
    const scope = await lockMemoryScopeById(tx, row.id);
    if (scope === null) return null;
    const suspended = scope.syncState === 'SUSPENDED';
    if (suspended === input.suspended) return { scope, seq: null };
    await tx.memoryScope.update({
      where: { id: scope.id },
      data: input.suspended
        ? {
            syncState: 'SUSPENDED',
            suspendedAt: now,
            suspendedReason: input.reason?.slice(0, 256) ?? null,
          }
        : { syncState: 'ACTIVE', suspendedAt: null, suspendedReason: null },
    });
    const change = await appendMemoryChange(tx, scope, {
      kind: 'SCOPE_UPDATED',
      at: now,
    });
    return { scope, seq: change.seq };
  }, MEMORY_SCOPE_TRANSACTION);
  if (result === null) return { found: false, changed: false };
  if (result.seq === null) return { found: true, changed: false };
  logger.info('memory_sync.scope.suspension', { suspended: input.suspended });
  await publishMemoryScopeSignal({
    userId: result.scope.userId,
    scopeId: result.scope.externalId,
    seq: result.seq,
    reason: 'changed',
    at: now,
  });
  return { found: true, changed: true };
}
