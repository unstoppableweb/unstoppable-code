import {
  MEMORY_SYNC_LIMITS,
  memorySyncJsonBytes,
  type MemoryChangesPage,
  type MemoryDocument,
  type MemoryNoteRecord,
  type MemoryRevisionRecord,
  type MemoryScopeRecord,
  type MemorySnapshotPage,
} from '@canopy/protocol/memory-sync';
import type { EncryptionEnv } from '@/lib/crypto/envelope-encryption';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  MEMORY_DOCUMENT_VERSION_SELECT,
  memoryDocument,
  memoryDocumentsAtRevision,
} from './document-store';
import { memorySyncError, memorySyncResult } from './errors';
import { readMemoryChangesPage } from './feed-store';
import { MEMORY_NOTE_RECORD_SELECT, memoryNoteRecord } from './note-records';
import {
  MemoryExportTokenSchema,
  MemoryRevisionTokenSchema,
  MemorySnapshotTokenSchema,
  decodeMemoryPageToken,
  encodeMemoryPageToken,
  type MemoryExportToken,
  type MemoryRevisionToken,
  type MemorySnapshotToken,
} from './page-token';
import {
  MEMORY_REVISION_RECORD_SELECT,
  memoryRevisionRecord,
} from './revision-records';
import {
  withMissingScopeDetail,
  type MemoryScopeContext,
} from './scope-service';
import {
  MEMORY_SCOPE_RECORD_SELECT,
  memoryScopeCursor,
  memoryScopeRecord,
} from './scope-store';

/*
 * Scope reads (CAN-5184, contract sections 9.1, 9.3, 14.1 and 14.4): the
 * change feed, snapshots, history and export. Snapshot, export and revision
 * pages hold at most `snapshotPageMaxBytes` of encoded items and always at
 * least one, which the document and note limits keep within a page. A
 * snapshot's notes are the notes pending at its pinned position: put at or
 * before it and still pending, or closed only after it, so a replica that
 * applies the snapshot and then pulls from its cursor sees every later put
 * and close exactly once. Export is live: it pins only the revision of its
 * documents and lists notes as they are when each page is read.
 */

const PAGE_ENVELOPE_BYTES = MEMORY_SYNC_LIMITS.changesPageEnvelopeMaxBytes;
const BATCH = 64;

const SNAPSHOT_SCOPE_SELECT = {
  id: true,
  externalId: true,
  revision: true,
  changeSeq: true,
  feedGeneration: true,
  feedPrunedThroughSeq: true,
} satisfies Prisma.MemoryScopeSelect;

type PageScope = Prisma.MemoryScopeGetPayload<{
  select: typeof SNAPSHOT_SCOPE_SELECT;
}>;

interface DocumentPage {
  readonly documents: MemoryDocument[];
  /** The last path identity added, when the page filled before the end. */
  readonly after: string | null;
  readonly done: boolean;
  readonly bytes: number;
}

function pageHasRoom(count: number, bytes: number, itemBytes: number): boolean {
  return (
    count === 0 ||
    PAGE_ENVELOPE_BYTES + bytes + count + itemBytes <=
      MEMORY_SYNC_LIMITS.snapshotPageMaxBytes
  );
}

async function documentsPage(
  tx: Prisma.TransactionClient,
  scope: Pick<PageScope, 'id' | 'externalId'>,
  revision: number,
  after: string | null,
  env: EncryptionEnv | undefined,
): Promise<DocumentPage> {
  const documents: MemoryDocument[] = [];
  let bytes = 0;
  let cursor = after;
  let lastAdded = after;
  for (;;) {
    const rows = await tx.memoryDocumentVersion.findMany({
      where: {
        ...memoryDocumentsAtRevision(scope.id, revision),
        ...(cursor === null ? {} : { pathIdentity: { gt: cursor } }),
      },
      orderBy: { pathIdentity: 'asc' },
      take: BATCH,
      select: MEMORY_DOCUMENT_VERSION_SELECT,
    });
    for (const row of rows) {
      const document = memoryDocument(scope.externalId, row, env);
      const documentBytes = memorySyncJsonBytes(document);
      if (!pageHasRoom(documents.length, bytes, documentBytes)) {
        return { documents, after: lastAdded, done: false, bytes };
      }
      documents.push(document);
      bytes += documentBytes;
      lastAdded = row.pathIdentity;
    }
    if (rows.length < BATCH) {
      return { documents, after: lastAdded, done: true, bytes };
    }
    cursor = rows.at(-1)?.pathIdentity ?? cursor;
  }
}

interface NotePage {
  readonly notes: MemoryNoteRecord[];
  readonly after: string | null;
  readonly done: boolean;
}

async function notesPage(
  tx: Prisma.TransactionClient,
  scope: Pick<PageScope, 'id' | 'externalId'>,
  where: Prisma.MemoryNoteWhereInput,
  after: string | null,
  usedBytes: number,
  usedCount: number,
  project: (record: MemoryNoteRecord) => MemoryNoteRecord,
  env: EncryptionEnv | undefined,
): Promise<NotePage> {
  const notes: MemoryNoteRecord[] = [];
  let bytes = usedBytes;
  let count = usedCount;
  let cursor = after === null ? null : BigInt(after);
  let lastAdded: string | null = after;
  for (;;) {
    const rows = await tx.memoryNote.findMany({
      where: {
        memoryScopeId: scope.id,
        ...where,
        ...(cursor === null ? {} : { id: { gt: cursor } }),
      },
      orderBy: { id: 'asc' },
      take: BATCH,
      select: { ...MEMORY_NOTE_RECORD_SELECT, id: true },
    });
    for (const row of rows) {
      const record = project(memoryNoteRecord(scope.externalId, row, env));
      const recordBytes = memorySyncJsonBytes(record);
      if (!pageHasRoom(count, bytes, recordBytes)) {
        return { notes, after: lastAdded, done: false };
      }
      notes.push(record);
      bytes += recordBytes;
      count += 1;
      lastAdded = row.id.toString();
    }
    if (rows.length < BATCH) return { notes, after: lastAdded, done: true };
    cursor = rows.at(-1)?.id ?? cursor;
  }
}

async function revisionKept(
  tx: Prisma.TransactionClient,
  scope: Pick<PageScope, 'id' | 'revision'>,
  revision: number,
): Promise<boolean> {
  if (revision > scope.revision) return false;
  if (revision === 0 || revision === scope.revision) return true;
  const kept = await tx.memoryRevision.findUnique({
    where: { memoryScopeId_revision: { memoryScopeId: scope.id, revision } },
    select: { id: true },
  });
  return kept !== null;
}

async function pageScope(
  tx: Prisma.TransactionClient,
  context: MemoryScopeContext,
): Promise<PageScope> {
  const scope = await tx.memoryScope.findUnique({
    where: { id: context.id },
    select: SNAPSHOT_SCOPE_SELECT,
  });
  if (scope === null) throw memorySyncError('memory_scope_not_found');
  return scope;
}

function pendingAt(record: MemoryNoteRecord): MemoryNoteRecord {
  return {
    ...record,
    state: 'pending',
    consumedInRevision: null,
    closedAt: null,
  };
}

/**
 * Notes pending at revision `revision` and feed position `seq`: put at or
 * before it, and pending then. The caller has checked that retention has not
 * pruned past `seq`, so a note put after it still has its `note_put` entry.
 */
function pendingAtWhere(
  revision: number,
  seq: bigint,
): Prisma.MemoryNoteWhereInput {
  return {
    changes: { none: { kind: 'NOTE_PUT', seq: { gt: seq } } },
    OR: [
      { state: 'PENDING' },
      { state: 'CONSOLIDATED', consumedInRevision: { gt: revision } },
      {
        state: { in: ['TOMBSTONED', 'WITHHELD'] },
        changes: { some: { kind: 'NOTE_REMOVED', seq: { gt: seq } } },
      },
    ],
  };
}

export async function readMemorySnapshotPage(input: {
  readonly scope: MemoryScopeContext;
  readonly pageToken: string | null;
  readonly env?: EncryptionEnv;
}): Promise<MemorySnapshotPage> {
  const scopeId = input.scope.externalId;
  return prisma.$transaction(
    async (tx) => {
      const scope = await pageScope(tx, input.scope);
      const token: MemorySnapshotToken =
        input.pageToken === null
          ? {
              v: 1,
              kind: 'snapshot',
              scopeId,
              revision: scope.revision,
              generation: scope.feedGeneration,
              seq: scope.changeSeq.toString(),
              phase: 'documents',
              after: null,
            }
          : decodeMemoryPageToken(
              MemorySnapshotTokenSchema,
              input.pageToken,
              scopeId,
            );
      const seq = BigInt(token.seq);
      if (
        token.generation !== scope.feedGeneration ||
        seq < scope.feedPrunedThroughSeq ||
        seq > scope.changeSeq ||
        !(await revisionKept(tx, scope, token.revision))
      ) {
        throw memorySyncError('memory_cursor_expired');
      }
      let documents: MemoryDocument[] = [];
      let usedBytes = 0;
      let phase = token.phase;
      let after = token.after;
      if (phase === 'documents') {
        const page = await documentsPage(
          tx,
          scope,
          token.revision,
          after,
          input.env,
        );
        documents = page.documents;
        usedBytes = page.bytes;
        if (!page.done) {
          return {
            scopeId,
            revision: token.revision,
            cursor: memoryScopeCursor(scopeId, token.generation, seq),
            documents,
            pendingNotes: [],
            nextPageToken: encodeMemoryPageToken({
              ...token,
              after: page.after,
            }),
          };
        }
        phase = 'notes';
        after = null;
      }
      const notes = await notesPage(
        tx,
        scope,
        pendingAtWhere(token.revision, seq),
        after,
        usedBytes,
        documents.length,
        pendingAt,
        input.env,
      );
      return {
        scopeId,
        revision: token.revision,
        cursor: memoryScopeCursor(scopeId, token.generation, seq),
        documents,
        pendingNotes: notes.notes,
        nextPageToken: notes.done
          ? null
          : encodeMemoryPageToken({ ...token, phase, after: notes.after }),
      };
    },
    { isolationLevel: 'RepeatableRead', timeout: 30_000 },
  );
}

export async function readMemoryScopeExportPage(input: {
  readonly scope: MemoryScopeContext;
  readonly pageToken: string | null;
  readonly env?: EncryptionEnv;
}): Promise<{
  scope: MemoryScopeRecord;
  revision: number;
  documents: MemoryDocument[];
  notes: MemoryNoteRecord[];
  nextPageToken: string | null;
}> {
  const scopeId = input.scope.externalId;
  return prisma.$transaction(
    async (tx) => {
      const scope = await pageScope(tx, input.scope);
      const recordRow = await tx.memoryScope.findUniqueOrThrow({
        where: { id: scope.id },
        select: MEMORY_SCOPE_RECORD_SELECT,
      });
      const token: MemoryExportToken =
        input.pageToken === null
          ? {
              v: 1,
              kind: 'export',
              scopeId,
              revision: scope.revision,
              phase: 'documents',
              after: null,
            }
          : decodeMemoryPageToken(
              MemoryExportTokenSchema,
              input.pageToken,
              scopeId,
            );
      if (!(await revisionKept(tx, scope, token.revision))) {
        throw memorySyncError('memory_history_unavailable');
      }
      let documents: MemoryDocument[] = [];
      let usedBytes = 0;
      let phase = token.phase;
      let after = token.after;
      if (phase === 'documents') {
        const page = await documentsPage(
          tx,
          scope,
          token.revision,
          after,
          input.env,
        );
        documents = page.documents;
        usedBytes = page.bytes;
        if (!page.done) {
          return {
            scope: memoryScopeRecord(recordRow),
            revision: token.revision,
            documents,
            notes: [],
            nextPageToken: encodeMemoryPageToken({
              ...token,
              after: page.after,
            }),
          };
        }
        phase = 'notes';
        after = null;
      }
      const notes = await notesPage(
        tx,
        scope,
        {},
        after,
        usedBytes,
        documents.length,
        (record) => record,
        input.env,
      );
      return {
        scope: memoryScopeRecord(recordRow),
        revision: token.revision,
        documents,
        notes: notes.notes,
        nextPageToken: notes.done
          ? null
          : encodeMemoryPageToken({ ...token, phase, after: notes.after }),
      };
    },
    { isolationLevel: 'RepeatableRead', timeout: 30_000 },
  );
}

export async function readMemoryRevisionDocumentsPage(input: {
  readonly scope: MemoryScopeContext;
  readonly revision: number;
  readonly pageToken: string | null;
  readonly env?: EncryptionEnv;
}): Promise<{
  scopeId: string;
  revision: number;
  documents: MemoryDocument[];
  nextPageToken: string | null;
}> {
  const scopeId = input.scope.externalId;
  return prisma.$transaction(
    async (tx) => {
      const scope = await pageScope(tx, input.scope);
      if (input.revision > scope.revision) {
        throw memorySyncError('memory_invalid_request', {
          message: 'That revision does not exist yet.',
        });
      }
      const token: MemoryRevisionToken =
        input.pageToken === null
          ? {
              v: 1,
              kind: 'revision',
              scopeId,
              revision: input.revision,
              after: null,
            }
          : decodeMemoryPageToken(
              MemoryRevisionTokenSchema,
              input.pageToken,
              scopeId,
            );
      if (token.revision !== input.revision) {
        throw memorySyncError('memory_invalid_request', {
          message: 'The page token is for another revision.',
        });
      }
      if (!(await revisionKept(tx, scope, token.revision))) {
        throw memorySyncError('memory_history_unavailable');
      }
      const page = await documentsPage(
        tx,
        scope,
        token.revision,
        token.after,
        input.env,
      );
      return {
        scopeId,
        revision: token.revision,
        documents: page.documents,
        nextPageToken: page.done
          ? null
          : encodeMemoryPageToken({ ...token, after: page.after }),
      };
    },
    { isolationLevel: 'RepeatableRead', timeout: 30_000 },
  );
}

export async function listMemoryRevisions(input: {
  readonly scope: MemoryScopeContext;
  readonly before?: number;
  readonly limit?: number;
}): Promise<{ revisions: MemoryRevisionRecord[]; nextBefore: number | null }> {
  const limit = Math.min(
    Math.max(input.limit ?? MEMORY_SYNC_LIMITS.historyPageMax, 1),
    MEMORY_SYNC_LIMITS.historyPageMax,
  );
  const rows = await prisma.memoryRevision.findMany({
    where: {
      memoryScopeId: input.scope.id,
      ...(input.before === undefined ? {} : { revision: { lt: input.before } }),
    },
    orderBy: { revision: 'desc' },
    take: limit + 1,
    select: MEMORY_REVISION_RECORD_SELECT,
  });
  const page = rows.slice(0, limit);
  return {
    revisions: page.map(memoryRevisionRecord),
    nextBefore: rows.length > limit ? (page.at(-1)?.revision ?? null) : null,
  };
}

export async function readMemoryChanges(input: {
  readonly userId: number;
  readonly scopeId: string;
  readonly cursor: string;
  readonly limit?: number;
  readonly env?: EncryptionEnv;
}): Promise<MemoryChangesPage> {
  const read = await readMemoryChangesPage({
    scope: { userId: input.userId, scopeId: input.scopeId },
    cursor: input.cursor,
    limit: input.limit,
    env: input.env,
  });
  return memorySyncResult(
    await withMissingScopeDetail(input.userId, input.scopeId, read),
  ).page;
}
