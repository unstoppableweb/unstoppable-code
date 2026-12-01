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

/*
 * Consent to Cloud consolidation (CAN-5187, contract sections 17 and 18.1).
 * The scope's own choice wins over the account's unless it is INHERIT. The
 * Cloud reads it from storage, never from the candidate row it listed, at
 * each point it acts on it: the policy, right before the model is called,
 * and under the commit's scope lock with the account's settings row locked
 * FOR SHARE, so consent withdrawn while a run is out stops its commit and a
 * withdrawal cannot land between that check and the commit.
 */

/** Whether the person lets the Cloud consolidate a scope with this choice. */
export function serverConsolidationConsented(
  scopeConsent: DbScopeConsent,
  settings: Pick<MemorySyncSettings, 'serverConsolidation'>,
): boolean {
  return scopeConsent === 'INHERIT'
    ? settings.serverConsolidation === 'allowed'
    : scopeConsent === 'ALLOWED';
}

/** The scope's consent as stored now; null once the scope is gone. */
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

/**
 * Refuses a commit under a Cloud lease the person no longer allows: sync
 * off, the scope kept on devices or suspended (as any write), or consent
 * withdrawn (`memory_lease_not_eligible`). Runs under the commit's scope
 * lock and holds the account's settings row FOR SHARE until the commit ends.
 */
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
