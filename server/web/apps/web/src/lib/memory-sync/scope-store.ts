import {
  MEMORY_SYNC_QUOTAS,
  MemoryUuidSchema,
  formatMemoryChangeCursor,
  type MemoryScopeRecord,
  type MemoryScopeRef,
} from '@canopy/protocol/memory-sync';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import type {
  MemoryChangeKind as DbMemoryChangeKind,
  MemoryNoteRemovalReason as DbMemoryNoteRemovalReason,
  MemoryScopeKind as DbMemoryScopeKind,
  MemoryScopeServerConsolidation as DbMemoryScopeServerConsolidation,
} from '../../../generated/client';
import {
  memorySyncFailure,
  type MemoryScopeAddress,
  type MemorySyncFailure,
} from './results';

const LOCKED_SCOPE_SELECT = {
  id: true,
  externalId: true,
  userId: true,
  kind: true,
  revision: true,
  changeSeq: true,
  feedGeneration: true,
  feedPrunedThroughSeq: true,
  leaseEpoch: true,
  syncState: true,
  oldestPendingAt: true,
  storedBytes: true,
  consolidationState: true,
} satisfies Prisma.MemoryScopeSelect;

export type LockedMemoryScope = Prisma.MemoryScopeGetPayload<{
  select: typeof LOCKED_SCOPE_SELECT;
}>;

export const MEMORY_SCOPE_RECORD_SELECT = {
  externalId: true,
  kind: true,
  projectExternalId: true,
  revision: true,
  changeSeq: true,
  feedGeneration: true,
  syncState: true,
  serverConsolidation: true,
  createdAt: true,
  updatedAt: true,
  user: { select: { externalId: true } },
} satisfies Prisma.MemoryScopeSelect;

export type MemoryScopeRecordRow = Prisma.MemoryScopeGetPayload<{
  select: typeof MEMORY_SCOPE_RECORD_SELECT;
}>;

const WIRE_SCOPE_KIND: Readonly<Record<DbMemoryScopeKind, 'user' | 'project'>> =
  { USER: 'user', PROJECT: 'project' };

const WIRE_SERVER_CONSOLIDATION: Readonly<
  Record<DbMemoryScopeServerConsolidation, 'inherit' | 'allowed' | 'disallowed'>
> = { INHERIT: 'inherit', ALLOWED: 'allowed', DISALLOWED: 'disallowed' };

export const MEMORY_SCOPE_TRANSACTION = {
  maxWait: 10_000,
  timeout: 30_000,
} as const;

export function memoryScopeCursor(
  scopeId: string,
  feedGeneration: number,
  seq: bigint,
): string {
  return formatMemoryChangeCursor({
    scopeId,
    generation: feedGeneration,
    seq: seq.toString(),
  });
}

export function memoryScopeRecord(
  row: MemoryScopeRecordRow,
): MemoryScopeRecord {
  return {
    scopeId: row.externalId,
    accountId: row.user.externalId,
    kind: WIRE_SCOPE_KIND[row.kind],
    projectId: row.projectExternalId,
    revision: row.revision,
    cursor: memoryScopeCursor(
      row.externalId,
      row.feedGeneration,
      row.changeSeq,
    ),
    syncState: row.syncState === 'SUSPENDED' ? 'suspended' : 'active',
    serverConsolidation: WIRE_SERVER_CONSOLIDATION[row.serverConsolidation],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function isMemoryUuid(value: string): boolean {
  return MemoryUuidSchema.safeParse(value).success;
}

export async function lockMemoryScope(
  tx: Prisma.TransactionClient,
  address: MemoryScopeAddress,
): Promise<LockedMemoryScope | null> {
  if (!isMemoryUuid(address.scopeId)) return null;
  const locked = await tx.$queryRaw<{ id: number }[]>(Prisma.sql`
    SELECT "id" FROM "memory_sync_scopes"
    WHERE "external_id" = ${address.scopeId}::uuid
      AND "user_id" = ${address.userId}
    FOR UPDATE
  `);
  const id = locked.at(0)?.id;
  if (id === undefined) return null;
  return tx.memoryScope.findUnique({
    where: { id },
    select: LOCKED_SCOPE_SELECT,
  });
}

export async function lockMemoryScopeById(
  tx: Prisma.TransactionClient,
  id: number,
): Promise<LockedMemoryScope | null> {
  const locked = await tx.$queryRaw<{ id: number }[]>(Prisma.sql`
    SELECT "id" FROM "memory_sync_scopes" WHERE "id" = ${id} FOR UPDATE
  `);
  if (locked.length === 0) return null;
  return tx.memoryScope.findUnique({
    where: { id },
    select: LOCKED_SCOPE_SELECT,
  });
}

export interface LockedAccountMemoryScope {
  readonly id: number;
  readonly externalId: string;
  readonly changeSeq: bigint;
}

export async function lockAccountMemoryScopes(
  tx: Prisma.TransactionClient,
  userId: number,
): Promise<LockedAccountMemoryScope[]> {
  return tx.$queryRaw<LockedAccountMemoryScope[]>(Prisma.sql`
    SELECT "id", "external_id"::text AS "externalId",
           "change_seq" AS "changeSeq"
    FROM "memory_sync_scopes"
    WHERE "user_id" = ${userId}
    ORDER BY "id"
    FOR UPDATE
  `);
}

export async function withLockedMemoryScope<T>(
  address: MemoryScopeAddress,
  work: (
    tx: Prisma.TransactionClient,
    scope: LockedMemoryScope,
  ) => Promise<T | MemorySyncFailure>,
): Promise<T | MemorySyncFailure> {
  return prisma.$transaction(async (tx) => {
    const scope = await lockMemoryScope(tx, address);
    if (scope === null) return memorySyncFailure('memory_scope_not_found');
    return work(tx, scope);
  }, MEMORY_SCOPE_TRANSACTION);
}

export interface MemoryChangeEntry {
  readonly kind: DbMemoryChangeKind;
  readonly at: Date;
  readonly memoryNoteId?: bigint;
  readonly memoryRevisionId?: number;
  readonly removedReason?: DbMemoryNoteRemovalReason;
}

export async function appendMemoryChange(
  tx: Prisma.TransactionClient,
  scope: Pick<LockedMemoryScope, 'id'>,
  entry: MemoryChangeEntry,
): Promise<{ readonly seq: bigint; readonly feedGeneration: number }> {
  const next = await tx.memoryScope.update({
    where: { id: scope.id },
    data: { changeSeq: { increment: 1 } },
    select: { changeSeq: true, feedGeneration: true },
  });
  await tx.memoryChange.create({
    data: {
      memoryScopeId: scope.id,
      seq: next.changeSeq,
      feedGeneration: next.feedGeneration,
      kind: entry.kind,
      memoryNoteId: entry.memoryNoteId ?? null,
      memoryRevisionId: entry.memoryRevisionId ?? null,
      removedReason: entry.removedReason ?? null,
      createdAt: entry.at,
    },
  });
  return { seq: next.changeSeq, feedGeneration: next.feedGeneration };
}

export async function oldestPendingAt(
  tx: Prisma.TransactionClient,
  scopeId: number,
): Promise<Date | null> {
  const oldest = await tx.memoryNote.findFirst({
    where: { memoryScopeId: scopeId, state: 'PENDING' },
    orderBy: { receivedAt: 'asc' },
    select: { receivedAt: true },
  });
  return oldest?.receivedAt ?? null;
}

export interface ResolveMemoryScopeInput {
  readonly userId: number;
  readonly scope: MemoryScopeRef;
  readonly create: boolean;
  readonly trackedWorkspaceId?: number | null;
}

export type ResolveMemoryScopeResult =
  | {
      readonly ok: true;
      readonly scope: MemoryScopeRecord;
      readonly created: boolean;
    }
  | MemorySyncFailure;

function scopeKey(
  userId: number,
  scope: MemoryScopeRef,
): {
  readonly userId: number;
  readonly kind: DbMemoryScopeKind;
  readonly projectExternalId: string | null;
} {
  return scope.kind === 'user'
    ? { userId, kind: 'USER', projectExternalId: null }
    : { userId, kind: 'PROJECT', projectExternalId: scope.projectId };
}

export async function resolveOrCreateMemoryScope(
  input: ResolveMemoryScopeInput,
): Promise<ResolveMemoryScopeResult> {
  const key = scopeKey(input.userId, input.scope);
  const find = (
    client: Prisma.TransactionClient,
  ): Promise<MemoryScopeRecordRow | null> =>
    client.memoryScope.findFirst({
      where: key,
      select: MEMORY_SCOPE_RECORD_SELECT,
    });
  const existing = await find(prisma);
  if (existing !== null) {
    return { ok: true, scope: memoryScopeRecord(existing), created: false };
  }
  if (!input.create) return memorySyncFailure('memory_scope_not_found');
  return prisma.$transaction(async (tx): Promise<ResolveMemoryScopeResult> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`memory-sync:scopes:${input.userId}`}, 0))`;
    const raced = await find(tx);
    if (raced !== null) {
      return { ok: true, scope: memoryScopeRecord(raced), created: false };
    }
    const scopes = await tx.memoryScope.count({
      where: { userId: input.userId },
    });
    if (scopes >= MEMORY_SYNC_QUOTAS.scopesPerAccount) {
      return memorySyncFailure('memory_quota_exceeded');
    }
    const created = await tx.memoryScope.create({
      data: {
        ...key,
        trackedWorkspaceId:
          key.kind === 'PROJECT' ? (input.trackedWorkspaceId ?? null) : null,
      },
      select: MEMORY_SCOPE_RECORD_SELECT,
    });
    return { ok: true, scope: memoryScopeRecord(created), created: true };
  }, MEMORY_SCOPE_TRANSACTION);
}
