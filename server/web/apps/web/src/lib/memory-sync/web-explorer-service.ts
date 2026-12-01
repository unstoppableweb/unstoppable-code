import { readRecordedMemoryMetrics } from './consolidation-state';
import {
  excerptFromProbeHead,
  memorySummaryProbeHead,
  titleFromProbeHead,
} from '@canopy/memory-consolidation/memory-summary';
import { redactMemoryContent } from '@canopy/memory-consolidation/redaction';
import {
  MEMORY_INDEX_PATH,
  MemoryCommitRequestSchema,
  MemoryNoteSchema,
  createMemoryUlidFactory,
  isMemoryDocumentPath,
  isMemoryNoteFileKey,
  memoryDocumentIdentity,
  type MemoryDocumentChange,
  type MemoryNoteRecord,
  type MemorySyncErrorCode,
} from '@canopy/protocol/memory-sync';
import { prisma } from '@/lib/prisma';
import { resolveTrackedWorkspaceAccess } from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import { commitMemoryScope } from './commit-service';
import { sha256Hex, utf8Bytes } from './crypto';
import {
  MEMORY_DOCUMENT_VERSION_SELECT,
  memoryDocument,
} from './document-store';
import { MemorySyncHttpError, memorySyncError } from './errors';
import { memoryUsageKey } from './lease-service';
import { MEMORY_NOTE_RECORD_SELECT, memoryNoteRecord } from './note-records';
import { editMemoryNote } from './note-push-service';
import {
  assertMemoryScopeWritable,
  loadMemoryScope,
  type MemoryScopeContext,
} from './scope-service';
import { readMemorySyncSettings } from './settings-service';
import { webMemoryDevice } from './web-device';
import type {
  WebMemoryDocument,
  WebMemoryFile,
  WebMemoryScope,
  WebMemoryStatus,
} from './web-explorer-contract';

/*
 * The web Memory explorer over synced memory (CAN-5193, contract section
 * 24.2), shaped for the shared Memory panel's host port
 * (`LocalMemoryClient` in `@canopy/app-core/local-memory`). A scope lists
 * its index, topics and pending inbox notes, titled the way the desktop
 * explorer titles them. A document's revision is its content hash, so an
 * edit conflicts only when that document changed; it commits a
 * `manual_edit` with holder `web`. A note edit is a `replace` and a note
 * delete a `tombstone`, pushed as the account's web device through the
 * checks every device push passes; under the scope lock the note must still
 * be pending with the content it was opened at, so of two overlapping edits
 * one wins and the other is a conflict. Edits are redacted as the desktop
 * explorer redacts them.
 */

const EDIT_ATTEMPTS = 2;
const PROJECT_UNAVAILABLE = 'Unavailable project';

/** A row's title and excerpt, from the head the desktop reads of a file. */
function summary(
  content: string,
  inbox: boolean,
): { readonly title?: string; readonly excerpt?: string } {
  const head = memorySummaryProbeHead(content);
  const title = titleFromProbeHead(head, { inbox });
  const excerpt = excerptFromProbeHead(head, {
    titled: title !== undefined,
  });
  return {
    ...(title === undefined ? {} : { title }),
    ...(excerpt === undefined ? {} : { excerpt }),
  };
}

async function projectUsable(
  userId: number,
  projectId: string | null,
): Promise<boolean> {
  if (projectId === null) return false;
  const access = await resolveTrackedWorkspaceAccess(
    { id: userId },
    projectId,
    'READ_ACTIVITY',
  );
  return access.ok;
}

/** The account's synced scopes, the user scope first. */
export async function listWebMemoryScopes(
  userId: number,
): Promise<WebMemoryScope[]> {
  const found = await prisma.memoryScope.findMany({
    where: { userId },
    orderBy: { id: 'asc' },
    select: {
      externalId: true,
      kind: true,
      projectExternalId: true,
      revision: true,
      changeSeq: true,
      feedGeneration: true,
      trackedWorkspace: { select: { name: true } },
    },
  });
  const rows = [
    ...found.filter((row) => row.kind === 'USER'),
    ...found.filter((row) => row.kind !== 'USER'),
  ];
  return Promise.all(
    rows.map(async (row): Promise<WebMemoryScope> => {
      const name =
        row.kind === 'USER'
          ? null
          : row.trackedWorkspace !== null &&
              (await projectUsable(userId, row.projectExternalId))
            ? row.trackedWorkspace.name
            : PROJECT_UNAVAILABLE;
      return {
        scopeId: row.externalId,
        kind: row.kind === 'USER' ? 'user' : 'project',
        projectId: row.projectExternalId,
        label: name,
        head: `${String(row.feedGeneration)}.${row.changeSeq.toString()}.${String(row.revision)}`,
      };
    }),
  );
}

async function usageCounts(
  scope: MemoryScopeContext,
): Promise<ReadonlyMap<string, number> | null> {
  const head = await prisma.memoryScope.findUniqueOrThrow({
    where: { id: scope.id },
    select: { usageTrackingSince: true },
  });
  if (head.usageTrackingSince === null) return null;
  const rows = await prisma.memoryUsageCounter.groupBy({
    by: ['fileKeyIdentity'],
    where: { memoryScopeId: scope.id },
    _sum: { usageCount: true },
  });
  return new Map(
    rows.map((row) => [row.fileKeyIdentity, row._sum.usageCount ?? 0]),
  );
}

export async function listWebMemoryFiles(
  userId: number,
  scopeId: string,
): Promise<WebMemoryFile[]> {
  const scope = await loadMemoryScope(userId, scopeId);
  const [versions, notes, usage] = await Promise.all([
    prisma.memoryDocumentVersion.findMany({
      where: { memoryScopeId: scope.id, revisionRemoved: null },
      orderBy: { pathIdentity: 'asc' },
      select: { ...MEMORY_DOCUMENT_VERSION_SELECT, createdAt: true },
    }),
    prisma.memoryNote.findMany({
      where: { memoryScopeId: scope.id, state: 'PENDING', kind: 'INBOX' },
      orderBy: { id: 'asc' },
      select: MEMORY_NOTE_RECORD_SELECT,
    }),
    usageCounts(scope),
  ]);
  const used = (fileKey: string): { readonly usageCount?: number } =>
    usage === null
      ? {}
      : { usageCount: usage.get(memoryUsageKey(fileKey)) ?? 0 };
  const documents = versions.map((version): WebMemoryFile => {
    const document = memoryDocument(scope.externalId, version);
    return {
      fileKey: document.path,
      kind: document.path === MEMORY_INDEX_PATH ? 'index' : 'topic',
      modifiedAt: version.createdAt.toISOString(),
      sizeBytes: version.contentBytes,
      ...summary(document.content, false),
      ...used(document.path),
    };
  });
  const inbox = notes.map((row): WebMemoryFile => {
    const note = memoryNoteRecord(scope.externalId, row);
    return {
      fileKey: note.fileKey,
      kind: 'inbox',
      modifiedAt: note.modifiedAt,
      sizeBytes: utf8Bytes(note.body),
      ...summary(note.body, true),
      ...(note.source === null
        ? {}
        : {
            source: {
              provider: note.source.provider,
              chatId: note.source.chatId,
            },
          }),
      ...used(note.fileKey),
    };
  });
  return [...documents, ...inbox];
}

async function pendingInboxNote(
  scope: MemoryScopeContext,
  fileKey: string,
): Promise<MemoryNoteRecord | null> {
  if (!isMemoryNoteFileKey(fileKey, 'inbox')) return null;
  const row = await prisma.memoryNote.findFirst({
    where: {
      memoryScopeId: scope.id,
      state: 'PENDING',
      kind: 'INBOX',
      fileKeyIdentity: fileKey.toLowerCase(),
    },
    select: MEMORY_NOTE_RECORD_SELECT,
  });
  return row === null ? null : memoryNoteRecord(scope.externalId, row);
}

interface CurrentDocument {
  readonly path: string;
  readonly content: string;
  readonly headRevision: number;
}

async function currentDocument(
  scope: MemoryScopeContext,
  path: string,
): Promise<CurrentDocument | null> {
  if (!isMemoryDocumentPath(path)) return null;
  return prisma.$transaction(
    async (tx) => {
      const head = await tx.memoryScope.findUniqueOrThrow({
        where: { id: scope.id },
        select: { revision: true },
      });
      const version = await tx.memoryDocumentVersion.findFirst({
        where: {
          memoryScopeId: scope.id,
          revisionRemoved: null,
          pathIdentity: memoryDocumentIdentity(path),
        },
        select: MEMORY_DOCUMENT_VERSION_SELECT,
      });
      if (version === null) return null;
      const document = memoryDocument(scope.externalId, version);
      return {
        path: document.path,
        content: document.content,
        headRevision: head.revision,
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}

function gone(): MemorySyncHttpError {
  return memorySyncError('memory_invalid_request', {
    message: 'This memory is no longer here. Refresh and try again.',
  });
}

function changedSinceOpened(): MemorySyncHttpError {
  return memorySyncError('memory_revision_conflict', {
    message: 'Memory changed since you opened it. Refresh before saving.',
  });
}

/** The refusal a note edit answered, as the error the web shows. */
function noteEditRefusal(code: MemorySyncErrorCode): MemorySyncHttpError {
  return code === 'memory_revision_conflict'
    ? changedSinceOpened()
    : memorySyncError(code);
}

function tooLarge(): MemorySyncHttpError {
  return memorySyncError('memory_invalid_request', {
    message: 'This memory is too large to save.',
  });
}

export async function readWebMemoryDocument(
  userId: number,
  scopeId: string,
  fileKey: string,
): Promise<WebMemoryDocument> {
  const scope = await loadMemoryScope(userId, scopeId);
  const document = await currentDocument(scope, fileKey);
  if (document !== null) {
    return {
      fileKey: document.path,
      revision: sha256Hex(document.content),
      items: [],
      markdown: document.content,
    };
  }
  const note = await pendingInboxNote(scope, fileKey);
  if (note === null) throw gone();
  return {
    fileKey: note.fileKey,
    revision: note.contentHash,
    items: [],
    markdown: note.body,
  };
}

function isSpaceOrTab(character: string | undefined): boolean {
  return character === ' ' || character === '\t';
}

/*
 * Trims scan inward from each end once. A regex anchored only at the end,
 * such as `/\n+$/`, retries from every position inside a long run that is
 * not at the end, which is quadratic in the browser's text.
 */
function trimSpacesAndTabs(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isSpaceOrTab(text[start])) start += 1;
  while (end > start && isSpaceOrTab(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

function withoutTrailingNewlines(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === '\n') end -= 1;
  return text.slice(0, end);
}

/**
 * The whole memory as the desktop explorer writes it: an optional `# title`
 * line, then the body, redacted.
 */
function composeMemoryMarkdown(
  title: string | undefined,
  body: string,
): string {
  const normalized = (text: string): string =>
    text.replace(/\r\n?/g, '\n').replace(/\0/g, '');
  const heading =
    title === undefined
      ? undefined
      : trimSpacesAndTabs(normalized(title).replace(/\n+/g, ' '));
  const text = withoutTrailingNewlines(
    normalized(body).replace(/^(?:[ \t]*\n)+/, ''),
  );
  if (heading === '') {
    throw memorySyncError('memory_invalid_request', {
      message: 'Add a title.',
    });
  }
  if (heading === undefined && text.trim() === '') {
    throw memorySyncError('memory_invalid_request', {
      message: 'Add the memory text.',
    });
  }
  return redactMemoryContent(
    heading === undefined
      ? `${text}\n`
      : text
        ? `# ${heading}\n\n${text}\n`
        : `# ${heading}\n`,
  );
}

async function writableScope(
  userId: number,
  scopeId: string,
): Promise<MemoryScopeContext> {
  const scope = await loadMemoryScope(userId, scopeId);
  await assertMemoryScopeWritable(scope, await readMemorySyncSettings(userId));
  return scope;
}

async function commitDocumentEdit(input: {
  readonly userId: number;
  readonly scopeId: string;
  readonly path: string;
  readonly revision: string;
  readonly content: string | null;
}): Promise<string> {
  const nextCommitId = createMemoryUlidFactory();
  for (let attempt = 1; ; attempt += 1) {
    const scope = await writableScope(input.userId, input.scopeId);
    const current = await currentDocument(scope, input.path);
    if (current === null) throw gone();
    if (sha256Hex(current.content) !== input.revision) {
      throw changedSinceOpened();
    }
    const change: MemoryDocumentChange =
      input.content === null
        ? { op: 'delete', path: current.path }
        : {
            op: 'put',
            path: current.path,
            content: input.content,
            contentHash: sha256Hex(input.content),
          };
    const request = MemoryCommitRequestSchema.safeParse({
      commitId: nextCommitId(),
      kind: 'manual_edit',
      baseRevision: current.headRevision,
      lease: null,
      changes: [change],
      consumedNoteIds: [],
      metadata: {
        model: null,
        promptVersion: null,
        consolidationPackageVersion: null,
        inputHash: null,
      },
    });
    if (!request.success) throw tooLarge();
    try {
      await commitMemoryScope({
        userId: input.userId,
        scope,
        holder: { kind: 'web' },
        request: request.data,
      });
      return current.path;
    } catch (error) {
      // Another document changed meanwhile; this one did not, so go again.
      if (
        error instanceof MemorySyncHttpError &&
        error.code === 'memory_revision_conflict' &&
        attempt < EDIT_ATTEMPTS
      ) {
        continue;
      }
      throw error;
    }
  }
}

export async function updateWebMemoryFile(input: {
  readonly userId: number;
  readonly accountExternalId: string;
  readonly scopeId: string;
  readonly fileKey: string;
  readonly revision: string;
  readonly title?: string;
  readonly body: string;
}): Promise<WebMemoryDocument> {
  const content = composeMemoryMarkdown(input.title, input.body);
  if (isMemoryDocumentPath(input.fileKey)) {
    const path = await commitDocumentEdit({
      ...input,
      path: input.fileKey,
      content,
    });
    return readWebMemoryDocument(input.userId, input.scopeId, path);
  }
  const scope = await writableScope(input.userId, input.scopeId);
  const note = await pendingInboxNote(scope, input.fileKey);
  if (note === null) throw gone();
  const now = new Date();
  const device = webMemoryDevice(input.accountExternalId);
  const replacement = MemoryNoteSchema.safeParse({
    noteId: createMemoryUlidFactory()(),
    kind: 'inbox',
    fileKey: note.fileKey,
    body: content,
    contentHash: sha256Hex(content),
    createdAt: note.createdAt,
    modifiedAt: now.toISOString(),
    device: { deviceId: device.deviceId, label: device.label },
    source: note.source,
    origin: note.origin,
    supersedes: note.noteId,
  });
  if (!replacement.success) throw tooLarge();
  const pushed = await editMemoryNote({
    userId: input.userId,
    scope,
    session: device,
    op: { op: 'replace', note: replacement.data },
    expected: {
      noteId: note.noteId,
      fileKey: note.fileKey,
      contentHash: input.revision,
    },
    now,
  });
  const [result] = pushed.results;
  if (result === undefined) throw gone();
  if (result.outcome === 'rejected') throw noteEditRefusal(result.code);
  return readWebMemoryDocument(
    input.userId,
    input.scopeId,
    result.outcome === 'renamed' ? result.fileKey : note.fileKey,
  );
}

export async function deleteWebMemoryFile(input: {
  readonly userId: number;
  readonly accountExternalId: string;
  readonly scopeId: string;
  readonly fileKey: string;
  readonly revision: string;
}): Promise<void> {
  if (isMemoryDocumentPath(input.fileKey)) {
    await commitDocumentEdit({ ...input, path: input.fileKey, content: null });
    return;
  }
  const scope = await writableScope(input.userId, input.scopeId);
  const note = await pendingInboxNote(scope, input.fileKey);
  if (note === null) throw gone();
  const pushed = await editMemoryNote({
    userId: input.userId,
    scope,
    session: webMemoryDevice(input.accountExternalId),
    op: {
      op: 'tombstone',
      noteId: note.noteId,
      deletedAt: new Date().toISOString(),
    },
    expected: {
      noteId: note.noteId,
      fileKey: note.fileKey,
      contentHash: input.revision,
    },
  });
  const [result] = pushed.results;
  if (result?.outcome === 'rejected') throw noteEditRefusal(result.code);
}

/**
 * One status line for every synced scope: the web lists them together and
 * cannot consolidate, so the line counts the notes waiting for a device or
 * the Cloud and says when memory last consolidated.
 */
export async function webMemoryStatus(
  userId: number,
): Promise<WebMemoryStatus> {
  const [pendingNotes, latest, metrics] = await Promise.all([
    prisma.memoryNote.count({
      where: { state: 'PENDING', kind: 'INBOX', memoryScope: { userId } },
    }),
    prisma.memoryScope.aggregate({
      where: { userId },
      _max: { lastConsolidatedAt: true },
    }),
    readRecordedMemoryMetrics(userId),
  ]);
  const lastConsolidatedAt =
    latest._max.lastConsolidatedAt?.toISOString() ?? null;
  return {
    pendingNotes,
    metrics,
    running: false,
    rebuilding: false,
    lastRunAt: lastConsolidatedAt,
    lastResult: lastConsolidatedAt === null ? null : 'success',
    lastReason: null,
    lastConsolidatedAt,
  };
}
