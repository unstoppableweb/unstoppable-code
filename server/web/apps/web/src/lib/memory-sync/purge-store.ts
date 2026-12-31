import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  isMemoryUuid,
  lockAccountMemoryScopes,
  lockMemoryScope,
  MEMORY_SCOPE_TRANSACTION,
} from './scope-store';

export interface PurgedMemoryScope {
  readonly scopeId: string;
  readonly seq: bigint;
}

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
