import type { MemorySyncSettings } from '@canopy/protocol/memory-sync';
import { prisma } from '@/lib/prisma';
import {
  Prisma,
  type MemoryScopeServerConsolidation as DbScopeConsent,
} from '../../../generated/client';
import { memorySyncFailure, type MemorySyncFailure } from './results';
import { lockedMemoryScopeWriteRefusal } from './scope-service';
import type { LockedMemoryScope } from './scope-store';
import { readMemorySyncSettings } from './settings-service';

export function serverConsolidationConsented(
  scopeConsent: DbScopeConsent,
  settings: Pick<MemorySyncSettings, 'serverConsolidation'>,
): boolean {
  return scopeConsent === 'INHERIT'
    ? settings.serverConsolidation === 'allowed'
    : scopeConsent === 'ALLOWED';
}

export async function currentServerConsolidationConsent(
  scope: { readonly id: number; readonly userId: number },
  tx: Prisma.TransactionClient = prisma,
): Promise<boolean | null> {
  const row = await tx.memoryScope.findUnique({
    where: { id: scope.id },
    select: { serverConsolidation: true },
  });
  if (row === null) return null;
  return serverConsolidationConsented(
    row.serverConsolidation,
    await readMemorySyncSettings(scope.userId, tx),
  );
}

export async function lockedCloudCommitRefusal(
  tx: Prisma.TransactionClient,
  scope: LockedMemoryScope,
): Promise<MemorySyncFailure | null> {
  await tx.$queryRaw(Prisma.sql`
    SELECT "id" FROM "memory_sync_settings"
    WHERE "user_id" = ${scope.userId}
    FOR SHARE
  `);
  const refusal = await lockedMemoryScopeWriteRefusal(tx, scope);
  if (refusal !== null) return refusal;
  return (await currentServerConsolidationConsent(scope, tx)) === true
    ? null
    : memorySyncFailure('memory_lease_not_eligible');
}
