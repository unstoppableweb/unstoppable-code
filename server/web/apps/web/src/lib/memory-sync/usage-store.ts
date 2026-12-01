import {
  MEMORY_SYNC_QUOTAS,
  memoryDocumentIdentity,
} from '@canopy/protocol/memory-sync';
import { Prisma } from '../../../generated/client';
import {
  memorySyncFailure,
  type MemoryScopeAddress,
  type MemorySyncFailure,
} from './results';
import { withLockedMemoryScope } from './scope-store';

/*
 * Usage counters (CAN-5184, contract section 15). A counter names a current
 * document or a pending note of its scope, by the case-folded key the device
 * counts it under. A push drops any other key: a device may count a note
 * consolidated, or a topic deleted, since it last pulled. A scope keeps at
 * most `usageKeysPerScopeMax` keys, as many as the documents and pending
 * notes it can hold, so live keys always fit: at the cap, counters whose
 * document or note is gone make room first, and a key still beyond the cap
 * is dropped. The retention sweep removes those counters too.
 */

export interface MemoryUsageDelta {
  readonly uses: number;
  readonly lastUsedAt: Date;
}

async function liveUsageKeys(
  tx: Prisma.TransactionClient,
  scopeId: number,
  keys: readonly string[],
): Promise<Set<string>> {
  const documents = await tx.memoryDocumentVersion.findMany({
    where: {
      memoryScopeId: scopeId,
      revisionRemoved: null,
      pathIdentity: { in: [...keys] },
    },
    select: { pathIdentity: true },
  });
  const notes = await tx.memoryNote.findMany({
    where: {
      memoryScopeId: scopeId,
      state: 'PENDING',
      fileKeyIdentity: { in: [...keys] },
    },
    select: { fileKeyIdentity: true },
  });
  return new Set([
    ...documents.map((document) => document.pathIdentity),
    ...notes.map((note) => note.fileKeyIdentity),
  ]);
}

async function storedUsageKeyCount(
  tx: Prisma.TransactionClient,
  scopeId: number,
): Promise<number> {
  const [row] = await tx.$queryRaw<{ keys: number }[]>(Prisma.sql`
    SELECT count(DISTINCT "file_key_identity")::int AS "keys"
    FROM "memory_sync_usage_counters"
    WHERE "memory_scope_id" = ${scopeId}
  `);
  return row?.keys ?? 0;
}

/** Deletes the scope's counters whose document or note is gone. */
export async function pruneMemoryUsageCounters(
  tx: Prisma.TransactionClient,
  scopeId: number,
): Promise<number> {
  return tx.$executeRaw(Prisma.sql`
    DELETE FROM "memory_sync_usage_counters" AS counter
    WHERE counter."memory_scope_id" = ${scopeId}
      AND NOT EXISTS (
        SELECT 1 FROM "memory_sync_document_versions" AS version
        WHERE version."memory_scope_id" = counter."memory_scope_id"
          AND version."revision_removed" IS NULL
          AND version."path_identity" = counter."file_key_identity"
      )
      AND NOT EXISTS (
        SELECT 1 FROM "memory_sync_notes" AS note
        WHERE note."memory_scope_id" = counter."memory_scope_id"
          AND note."state" = 'PENDING'
          AND note."file_key_identity" = counter."file_key_identity"
      )
  `);
}

/**
 * The document paths among `paths` that some device has counted a use of.
 * Pruning judges a topic unused only while its counters sum to zero.
 */
export async function usedMemoryDocumentPaths(
  tx: Prisma.TransactionClient,
  scopeId: number,
  paths: readonly string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const used = await tx.memoryUsageCounter.groupBy({
    by: ['fileKeyIdentity'],
    where: {
      memoryScopeId: scopeId,
      fileKeyIdentity: { in: paths.map(memoryDocumentIdentity) },
    },
    having: { usageCount: { _sum: { gt: 0 } } },
  });
  const keys = new Set(used.map((row) => row.fileKeyIdentity));
  return paths.filter((path) => keys.has(memoryDocumentIdentity(path)));
}

/** The pushed keys the scope stores counters for, in push order. */
async function admittedUsageKeys(
  tx: Prisma.TransactionClient,
  scopeId: number,
  keys: readonly string[],
): Promise<Set<string>> {
  const live = await liveUsageKeys(tx, scopeId, keys);
  if (live.size === 0) return live;
  const counted = await tx.memoryUsageCounter.findMany({
    where: { memoryScopeId: scopeId, fileKeyIdentity: { in: [...live] } },
    distinct: ['fileKeyIdentity'],
    select: { fileKeyIdentity: true },
  });
  const stored = new Set(counted.map((row) => row.fileKeyIdentity));
  const fresh = keys.filter((key) => live.has(key) && !stored.has(key));
  if (fresh.length === 0) return live;
  const cap = MEMORY_SYNC_QUOTAS.usageKeysPerScopeMax;
  let storedKeys = await storedUsageKeyCount(tx, scopeId);
  if (storedKeys + fresh.length > cap) {
    await pruneMemoryUsageCounters(tx, scopeId);
    storedKeys = await storedUsageKeyCount(tx, scopeId);
  }
  const room = Math.max(0, cap - storedKeys);
  return new Set([...stored, ...fresh.slice(0, room)]);
}

/**
 * Adds a device's usage deltas, keyed by usage key, to the scope's counters
 * under the scope lock, so the key check, the cap and the insert agree.
 */
interface MemoryUsageInput {
  readonly scope: MemoryScopeAddress;
  readonly deviceId: string;
  readonly deltas: ReadonlyMap<string, MemoryUsageDelta>;
  readonly now: Date;
}

export async function addMemoryUsage(
  input: MemoryUsageInput,
): Promise<{ readonly ok: true } | MemorySyncFailure> {
  return withLockedMemoryScope(input.scope, async (tx, scope) => {
    if (scope.syncState === 'SUSPENDED') {
      return memorySyncFailure('memory_scope_suspended');
    }
    return addLockedMemoryUsage(tx, scope.id, input);
  });
}

/** Writes counters for an ACTIVE scope whose row the caller already holds. */
export async function addLockedMemoryUsage(
  tx: Prisma.TransactionClient,
  scopeId: number,
  input: Omit<MemoryUsageInput, 'scope'>,
): Promise<{ readonly ok: true }> {
  const admitted = await admittedUsageKeys(tx, scopeId, [
    ...input.deltas.keys(),
  ]);
  const rows = [...input.deltas].filter(([key]) => admitted.has(key));
  if (rows.length === 0) return { ok: true };
  await tx.$executeRaw(Prisma.sql`
      INSERT INTO memory_sync_usage_counters
        (memory_scope_id, file_key_identity, device_id, usage_count,
         last_used_at, first_seen_at, updated_at)
      SELECT ${scopeId}, key, ${input.deviceId}::uuid, uses,
             used_at, ${input.now}, ${input.now}
      FROM unnest(
        ${rows.map(([key]) => key)}::text[],
        ${rows.map(([, row]) => row.uses)}::int[],
        ${rows.map(([, row]) => row.lastUsedAt.toISOString())}::timestamp(3)[]
      ) AS delta(key, uses, used_at)
      ON CONFLICT (memory_scope_id, file_key_identity, device_id) DO UPDATE SET
        usage_count = LEAST(
          memory_sync_usage_counters.usage_count::bigint + EXCLUDED.usage_count,
          2147483647
        )::int,
        last_used_at = GREATEST(
          memory_sync_usage_counters.last_used_at,
          EXCLUDED.last_used_at
        ),
        updated_at = EXCLUDED.updated_at
    `);
  return { ok: true };
}
