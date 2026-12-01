import {
  MEMORY_SYNC_LIMITS,
  memoryChangesPageHasRoom,
  memoryDocumentIdentity,
  memorySyncJsonBytes,
  parseMemoryChangeCursor,
  type MemoryChange,
  type MemoryChangesPage,
  type MemoryDocumentChange,
} from '@canopy/protocol/memory-sync';
import type { EncryptionEnv } from '@/lib/crypto/envelope-encryption';
import { prisma } from '@/lib/prisma';
import type {
  MemoryNoteRemovalReason as DbMemoryNoteRemovalReason,
  Prisma,
} from '../../../generated/client';
import {
  MEMORY_DOCUMENT_VERSION_SELECT,
  memoryDocument,
} from './document-store';
import { MEMORY_NOTE_RECORD_SELECT, memoryNoteRecord } from './note-records';
import {
  memorySyncFailure,
  type MemoryScopeAddress,
  type MemorySyncFailure,
} from './results';
import {
  MEMORY_REVISION_RECORD_SELECT,
  memoryRevisionRecord,
  type MemoryRevisionRecordRow,
} from './revision-records';
import {
  MEMORY_SCOPE_RECORD_SELECT,
  isMemoryUuid,
  memoryScopeCursor,
  memoryScopeRecord,
} from './scope-store';

/*
 * The change feed (CAN-5183, contract section 9). A page is read in one
 * repeatable-read snapshot: the scope's head and every entry at or below it
 * are visible together, so a page never skips an entry that a concurrent
 * write or retention pass is changing. A cursor from another feed generation,
 * from beyond the head, or from before what retention kept needs a snapshot
 * (`memory_cursor_expired`). A page stops before the entry that would take
 * it past the byte target, but always holds its first entry, which the commit
 * size limits keep within the hard maximum.
 */

const WIRE_REMOVAL_REASON: Readonly<
  Record<DbMemoryNoteRemovalReason, 'tombstoned' | 'superseded' | 'withheld'>
> = {
  TOMBSTONED: 'tombstoned',
  SUPERSEDED: 'superseded',
  WITHHELD: 'withheld',
};

const FEED_SCOPE_SELECT = {
  ...MEMORY_SCOPE_RECORD_SELECT,
  id: true,
  feedPrunedThroughSeq: true,
} satisfies Prisma.MemoryScopeSelect;

type FeedScope = Prisma.MemoryScopeGetPayload<{
  select: typeof FEED_SCOPE_SELECT;
}>;

const CHANGE_SELECT = {
  seq: true,
  kind: true,
  removedReason: true,
  createdAt: true,
  memoryNote: { select: MEMORY_NOTE_RECORD_SELECT },
  memoryRevision: { select: MEMORY_REVISION_RECORD_SELECT },
} satisfies Prisma.MemoryChangeSelect;

type ChangeRow = Prisma.MemoryChangeGetPayload<{
  select: typeof CHANGE_SELECT;
}>;

export type ReadMemoryChangesResult =
  | { readonly ok: true; readonly page: MemoryChangesPage }
  | MemorySyncFailure;

async function revisionChange(
  tx: Prisma.TransactionClient,
  scope: FeedScope,
  seq: string,
  revision: MemoryRevisionRecordRow,
  env: EncryptionEnv | undefined,
): Promise<MemoryChange> {
  const added = await tx.memoryDocumentVersion.findMany({
    where: { memoryScopeId: scope.id, revisionAdded: revision.revision },
    select: MEMORY_DOCUMENT_VERSION_SELECT,
  });
  const putIdentities = new Set(added.map((version) => version.pathIdentity));
  const puts: MemoryDocumentChange[] = added.map((version) => {
    const document = memoryDocument(scope.externalId, version, env);
    return {
      op: 'put',
      path: document.path,
      content: document.content,
      contentHash: document.contentHash,
    };
  });
  const deletes: MemoryDocumentChange[] = revision.changedPaths
    .filter((path) => !putIdentities.has(memoryDocumentIdentity(path)))
    .map((path) => ({ op: 'delete', path }));
  const consumed = await tx.memoryNote.findMany({
    where: { memoryScopeId: scope.id, consumedInRevision: revision.revision },
    orderBy: { externalId: 'asc' },
    select: { externalId: true },
  });
  return {
    kind: 'revision',
    seq,
    revision: memoryRevisionRecord(revision),
    changes: [...puts, ...deletes],
    consumedNoteIds: consumed.map((note) => note.externalId),
  };
}

async function feedChange(
  tx: Prisma.TransactionClient,
  scope: FeedScope,
  row: ChangeRow,
  env: EncryptionEnv | undefined,
): Promise<MemoryChange> {
  const seq = row.seq.toString();
  switch (row.kind) {
    case 'NOTE_PUT':
      if (row.memoryNote === null)
        throw new Error('A note entry lost its note');
      return {
        kind: 'note_put',
        seq,
        note: memoryNoteRecord(scope.externalId, row.memoryNote, env),
      };
    case 'NOTE_REMOVED':
      if (row.memoryNote === null || row.removedReason === null) {
        throw new Error('A removal entry lost its note');
      }
      return {
        kind: 'note_removed',
        seq,
        noteId: row.memoryNote.externalId,
        reason: WIRE_REMOVAL_REASON[row.removedReason],
        at: (row.memoryNote.closedAt ?? row.createdAt).toISOString(),
      };
    case 'REVISION':
      if (row.memoryRevision === null) {
        throw new Error('A revision entry lost its revision');
      }
      return revisionChange(tx, scope, seq, row.memoryRevision, env);
    case 'SCOPE_UPDATED':
      return { kind: 'scope_updated', seq, scope: memoryScopeRecord(scope) };
  }
}

function cursorExpired(
  scope: FeedScope,
  generation: number,
  seq: bigint,
): boolean {
  return (
    generation !== scope.feedGeneration ||
    seq > scope.changeSeq ||
    seq < scope.feedPrunedThroughSeq
  );
}

async function pageChanges(
  tx: Prisma.TransactionClient,
  scope: FeedScope,
  rows: readonly ChangeRow[],
  env: EncryptionEnv | undefined,
): Promise<{ changes: MemoryChange[]; lastSeq: bigint | null; cut: boolean }> {
  const changes: MemoryChange[] = [];
  let entriesBytes = 0;
  let lastSeq: bigint | null = null;
  for (const row of rows) {
    const change = await feedChange(tx, scope, row, env);
    const entryBytes = memorySyncJsonBytes(change);
    const page = { entryCount: changes.length, entriesBytes };
    if (!memoryChangesPageHasRoom(page, entryBytes)) {
      return { changes, lastSeq, cut: true };
    }
    if (
      MEMORY_SYNC_LIMITS.changesPageEnvelopeMaxBytes + entryBytes >
      MEMORY_SYNC_LIMITS.changesPageHardMaxBytes
    ) {
      throw new Error('A memory feed entry is over the page hard maximum');
    }
    changes.push(change);
    entriesBytes += entryBytes;
    lastSeq = row.seq;
  }
  return { changes, lastSeq, cut: false };
}

/**
 * The changes after `cursor`, oldest first, up to `limit` entries and the page
 * byte target.
 */
export async function readMemoryChangesPage(input: {
  readonly scope: MemoryScopeAddress;
  readonly cursor: string;
  readonly limit?: number;
  readonly env?: EncryptionEnv;
}): Promise<ReadMemoryChangesResult> {
  const cursor = parseMemoryChangeCursor(input.cursor);
  if (cursor === null || cursor.scopeId !== input.scope.scopeId) {
    return memorySyncFailure('memory_invalid_request');
  }
  if (!isMemoryUuid(input.scope.scopeId)) {
    return memorySyncFailure('memory_scope_not_found');
  }
  const limit = Math.min(
    Math.max(input.limit ?? MEMORY_SYNC_LIMITS.changesPageMax, 1),
    MEMORY_SYNC_LIMITS.changesPageMax,
  );
  const from = BigInt(cursor.seq);
  return prisma.$transaction(
    async (tx): Promise<ReadMemoryChangesResult> => {
      const scope = await tx.memoryScope.findFirst({
        where: { externalId: input.scope.scopeId, userId: input.scope.userId },
        select: FEED_SCOPE_SELECT,
      });
      if (scope === null) return memorySyncFailure('memory_scope_not_found');
      if (cursorExpired(scope, cursor.generation, from)) {
        return memorySyncFailure('memory_cursor_expired');
      }
      const rows = await tx.memoryChange.findMany({
        where: {
          memoryScopeId: scope.id,
          seq: { gt: from, lte: scope.changeSeq },
        },
        orderBy: { seq: 'asc' },
        take: limit + 1,
        select: CHANGE_SELECT,
      });
      const { changes, lastSeq, cut } = await pageChanges(
        tx,
        scope,
        rows.slice(0, limit),
        input.env,
      );
      const hasMore = cut || rows.length > limit;
      return {
        ok: true,
        page: {
          scopeId: scope.externalId,
          changes,
          nextCursor: memoryScopeCursor(
            scope.externalId,
            scope.feedGeneration,
            hasMore && lastSeq !== null ? lastSeq : scope.changeSeq,
          ),
          hasMore,
          headRevision: scope.revision,
        },
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}
