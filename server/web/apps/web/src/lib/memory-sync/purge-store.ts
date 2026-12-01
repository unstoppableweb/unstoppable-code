import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  isMemoryUuid,
  lockAccountMemoryScopes,
  lockMemoryScope,
  MEMORY_SCOPE_TRANSACTION,
} from './scope-store';

/*
 * "Delete from the cloud" (CAN-5183, contract sections 6.2, 6.3 and 14.4).
 * Content is encrypted per row, so purging is deleting rows: removing a scope
 * cascades to its notes, document versions, revisions, lease, feed and usage
 * counters. Each deleted scope leaves a tombstone (CAN-5184), so a device
 * still syncing it is told it was deleted rather than that it never existed.
 * Turning sync off is a settings change and deletes nothing.
 */

export interface PurgedMemoryScope {
  readonly scopeId: string;
  /** The feed position the scope had reached, for the deletion nudge. */
  readonly seq: bigint;
}

/** Records tombstones for scopes about to be deleted in `tx`. */
export async function tombstoneMemoryScopes(
  tx: Prisma.TransactionClient,
  userId: number,
  scopeIds: readonly string[],
  now: Date,
): Promise<void> {
  if (scopeIds.length === 0) return;
  await tx.memoryScopeTombstone.createMany({
    data: scopeIds.map((scopeExternalId) => ({
      userId,
      scopeExternalId,
      deletedAt: now,
    })),
    skipDuplicates: true,
  });
}

/**
 * Deletes one scope under its lock. Null when the account has no such scope,
 * including when a deletion that held the lock first has just removed it.
 */
export async function purgeMemoryScope(input: {
  readonly userId: number;
  readonly scopeId: string;
  readonly now?: Date;
}): Promise<{ readonly ok: true; readonly deleted: PurgedMemoryScope | null }> {
  if (!isMemoryUuid(input.scopeId)) return { ok: true, deleted: null };
  const now = input.now ?? new Date();
  return prisma.$transaction(async (tx) => {
    const scope = await lockMemoryScope(tx, {
      userId: input.userId,
      scopeId: input.scopeId,
    });
    if (scope === null) return { ok: true, deleted: null };
    await tombstoneMemoryScopes(tx, input.userId, [scope.externalId], now);
    await tx.memoryScope.delete({ where: { id: scope.id } });
    return {
      ok: true,
      deleted: { scopeId: scope.externalId, seq: scope.changeSeq },
    };
  }, MEMORY_SCOPE_TRANSACTION);
}

/**
 * Deletes every scope and device of the account and turns sync off. The
 * settings row and per-project choices stay: they record the user's choices,
 * not memory. Every scope is locked before any tombstone is written, as a
 * one-scope deletion does, so the two cannot deadlock; a scope deleted by
 * another request first is skipped, and one created after the locks is kept.
 */
export async function purgeMemorySyncAccount(input: {
  readonly userId: number;
  readonly now?: Date;
}): Promise<{
  readonly ok: true;
  readonly scopes: readonly PurgedMemoryScope[];
  readonly devices: number;
}> {
  const now = input.now ?? new Date();
  return prisma.$transaction(async (tx) => {
    const scopes = await lockAccountMemoryScopes(tx, input.userId);
    await tombstoneMemoryScopes(
      tx,
      input.userId,
      scopes.map((scope) => scope.externalId),
      now,
    );
    await tx.memoryScope.deleteMany({
      where: { id: { in: scopes.map((scope) => scope.id) } },
    });
    const devices = await tx.memorySyncDevice.deleteMany({
      where: { userId: input.userId },
    });
    await tx.memorySyncSettings.updateMany({
      where: { userId: input.userId },
      data: { enabled: false, enabledAt: null, revision: { increment: 1 } },
    });
    return {
      ok: true,
      scopes: scopes.map((scope) => ({
        scopeId: scope.externalId,
        seq: scope.changeSeq,
      })),
      devices: devices.count,
    };
  }, MEMORY_SCOPE_TRANSACTION);
}
