import {
  MEMORY_SYNC_QUOTAS,
  isMemoryDocumentPath,
  memoryDocumentIdentity,
  type MemoryLease,
  type MemoryLeaseAcquireResponse,
  type MemoryLeaseFence,
  type MemoryUsageAggregate,
} from '@canopy/protocol/memory-sync';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { MemorySyncDeviceSession } from './device-store';
import { memorySyncResult } from './errors';
import {
  acquireMemoryLease,
  releaseMemoryLease,
  renewMemoryLeaseLocked,
  type MemoryLeaseHolderInput,
  type RenewedMemoryLease,
} from './lease-store';
import { publishMemoryScopeSignal } from './realtime';
import {
  lockedMemoryScopeWriteRefusal,
  withMissingScopeDetail,
  type MemoryScopeContext,
} from './scope-service';
import { withLockedMemoryScope } from './scope-store';
import { addMemoryUsage, type MemoryUsageDelta } from './usage-store';

/*
 * Leases and usage (CAN-5184, contract sections 11 and 15). A desktop holds
 * a lease through its current device session; the grant answers the pending
 * note count and the usage aggregate the holder prunes from. A renewal reads
 * the scope's write rules again under the scope lock, so a scope suspended or
 * kept on devices after the route's check extends no lease; a release is
 * always allowed, so a holder can let go. Usage pushes add per-device deltas
 * for the scope's documents and pending notes, at least once: a retried delta
 * over-counts, which only makes pruning less likely.
 */

const logger = loggerFor('memory-sync-lease');

/** Usage rows are keyed like the desktop's usage file: the case-folded key. */
export function memoryUsageKey(fileKey: string): string {
  return isMemoryDocumentPath(fileKey)
    ? memoryDocumentIdentity(fileKey)
    : fileKey.toLowerCase();
}

export async function memoryUsageAggregate(input: {
  readonly scopeRowId: number;
  readonly trackingSince: Date | null;
}): Promise<MemoryUsageAggregate> {
  const rows = await prisma.memoryUsageCounter.groupBy({
    by: ['fileKeyIdentity'],
    where: { memoryScopeId: input.scopeRowId },
    _sum: { usageCount: true },
    _max: { lastUsedAt: true },
    _min: { firstSeenAt: true },
    orderBy: { fileKeyIdentity: 'asc' },
    take: MEMORY_SYNC_QUOTAS.usageKeysPerScopeMax,
  });
  return {
    trackingSince: input.trackingSince?.toISOString() ?? null,
    entries: rows.flatMap((row) =>
      row._min.firstSeenAt === null
        ? []
        : [
            {
              fileKey: row.fileKeyIdentity,
              usageCount: row._sum.usageCount ?? 0,
              lastUsedAt: row._max.lastUsedAt?.toISOString() ?? null,
              firstSeenAt: row._min.firstSeenAt.toISOString(),
            },
          ],
    ),
  };
}

export async function acquireMemoryScopeLease(input: {
  readonly userId: number;
  readonly scope: MemoryScopeContext;
  readonly holder: MemoryLeaseHolderInput;
  readonly reason: MemoryLease['reason'];
  readonly now?: Date;
}): Promise<MemoryLeaseAcquireResponse> {
  const now = input.now ?? new Date();
  const scopeId = input.scope.externalId;
  const acquired = memorySyncResult(
    await withMissingScopeDetail(
      input.userId,
      scopeId,
      await acquireMemoryLease({
        scope: { userId: input.userId, scopeId },
        holder: input.holder,
        reason: input.reason,
        now,
      }),
    ),
    now,
  );
  const scope = await prisma.memoryScope.findUniqueOrThrow({
    where: { id: input.scope.id },
    select: { usageTrackingSince: true, changeSeq: true },
  });
  logger.info('memory_sync.lease.grant', {
    holder: input.holder.kind,
    granted: acquired.granted,
    reason: input.reason,
  });
  if (acquired.granted) {
    await publishMemoryScopeSignal({
      userId: input.userId,
      scopeId,
      seq: scope.changeSeq,
      reason: 'lease',
      at: now,
    });
  }
  return {
    lease: acquired.lease,
    pendingNoteCount: acquired.pendingNoteCount,
    usage: await memoryUsageAggregate({
      scopeRowId: input.scope.id,
      trackingSince: scope.usageTrackingSince,
    }),
  };
}

export async function renewMemoryScopeLease(input: {
  readonly userId: number;
  readonly scope: MemoryScopeContext;
  readonly fence: MemoryLeaseFence;
  readonly now?: Date;
}): Promise<{ lease: MemoryLease }> {
  const scopeId = input.scope.externalId;
  const now = input.now ?? new Date();
  const renewed = memorySyncResult(
    await withMissingScopeDetail(
      input.userId,
      scopeId,
      await withLockedMemoryScope<RenewedMemoryLease>(
        { userId: input.userId, scopeId },
        async (tx, scope) =>
          (await lockedMemoryScopeWriteRefusal(tx, scope)) ??
          renewMemoryLeaseLocked(tx, scope, input.fence, now),
      ),
    ),
  );
  return { lease: renewed.lease };
}

export async function releaseMemoryScopeLease(input: {
  readonly userId: number;
  readonly scope: MemoryScopeContext;
  readonly fence: MemoryLeaseFence;
  readonly outcome: 'committed' | 'clean' | 'abandoned' | 'failed';
  readonly now?: Date;
}): Promise<void> {
  const scopeId = input.scope.externalId;
  const released = memorySyncResult(
    await withMissingScopeDetail(
      input.userId,
      scopeId,
      await releaseMemoryLease({
        scope: { userId: input.userId, scopeId },
        fence: input.fence,
        outcome: input.outcome,
        now: input.now,
      }),
    ),
  );
  if (released.released) {
    await publishMemoryScopeSignal({
      userId: input.userId,
      scopeId,
      seq: input.scope.changeSeq,
      reason: 'lease',
    });
  }
}

/**
 * Adds one push of usage deltas to the device's counters. Keys naming no
 * current document or pending note of the scope are dropped, and the scope
 * keeps at most `usageKeysPerScopeMax` keys.
 */
export async function pushMemoryUsage(input: {
  readonly scope: MemoryScopeContext;
  readonly session: MemorySyncDeviceSession;
  readonly deltas: readonly {
    readonly fileKey: string;
    readonly uses: number;
    readonly lastUsedAt: string;
  }[];
  readonly now?: Date;
}): Promise<void> {
  const now = input.now ?? new Date();
  const merged = new Map<string, MemoryUsageDelta>();
  for (const delta of input.deltas) {
    const key = memoryUsageKey(delta.fileKey);
    const lastUsedAt = new Date(
      Math.min(new Date(delta.lastUsedAt).getTime(), now.getTime()),
    );
    const known = merged.get(key);
    merged.set(key, {
      uses: (known?.uses ?? 0) + delta.uses,
      lastUsedAt:
        known === undefined || lastUsedAt > known.lastUsedAt
          ? lastUsedAt
          : known.lastUsedAt,
    });
  }
  if (merged.size === 0) return;
  const scopeId = input.scope.externalId;
  memorySyncResult(
    await withMissingScopeDetail(
      input.scope.userId,
      scopeId,
      await addMemoryUsage({
        scope: { userId: input.scope.userId, scopeId },
        deviceId: input.session.deviceId,
        deltas: merged,
        now,
      }),
    ),
  );
}
