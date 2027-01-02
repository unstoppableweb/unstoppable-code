import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MEMORY_SYNC_LIMITS,
  MemoryNoteFileKeySchema,
  isMemoryDocumentPath,
  isMemoryNoteOriginBlocked,
  memorySyncJsonBytes,
  type MemoryNote,
  type MemoryNoteOp,
  type MemoryNoteOpResult,
  type MemoryOriginPolicy,
  type MemorySyncOutboxFile,
  type MemorySyncStateFile,
} from '@canopy/protocol/memory-sync';
import { withMemoryWriteLock } from '../edit-coordination';
import { retireImportNotes } from '@canopy/memory-store/import/ledger';
import {
  assertMemoryPathContained,
  assertMemoryScopeLockHeld,
  isMemoryMarkdownFileName,
  isNodeError,
  moveWithoutReplacing,
  readMemoryText,
  replaceMemoryFileDurablyIfUnchanged,
  writeMemoryFileDurably,
  assertMemoryAccessContained,
} from '@canopy/memory-store/memory-files';
import { memoryNoteId } from '@canopy/memory-store/note-identity';
import { LocalMemoryScopeLockLostError } from '../scope-lock';
import { renderPulledNote } from './note-records';
import {
  readMemorySyncOutbox,
  readMemorySyncState,
  sha256Hex,
  writeMemorySyncOutbox,
  writeMemorySyncState,
  type MemoryReplicaBinding,
} from './replica-files';

type OutboxEntry = MemorySyncOutboxFile['ops'][number];
type LocalDelete = NonNullable<MemorySyncOutboxFile['localDeletes']>[number];
type NoteWriteOp = Extract<MemoryNoteOp, { op: 'put' | 'replace' }>;

interface QueuedEntry extends OutboxEntry {
  seq: number;
  sent: boolean;
}

interface Outbox {
  file: MemorySyncOutboxFile;
  entries: QueuedEntry[];
  localDeletes: LocalDelete[];
  nextSeq: number;
  upgraded: boolean;
}

export type MemoryPushBatch = ReadonlyArray<{
  readonly seq: number;
  readonly op: MemoryNoteOp;
}>;

function opNoteId(op: MemoryNoteOp): string {
  return op.op === 'tombstone' ? op.noteId : op.note.noteId;
}

function retires(op: MemoryNoteOp, noteId: string): boolean {
  return op.op === 'tombstone'
    ? op.noteId === noteId
    : op.note.supersedes === noteId;
}

export class MemorySyncOutboxUnreadableError extends Error {
  constructor() {
    super('The memory sync outbox could not be read');
    this.name = 'MemorySyncOutboxUnreadableError';
  }
}

async function readOutbox(
  scopeDir: string,
  binding: MemoryReplicaBinding,
): Promise<Outbox> {
  const file = await readMemorySyncOutbox(scopeDir, binding);
  if (file === null) throw new MemorySyncOutboxUnreadableError();
  let nextSeq = Math.max(
    file.nextSeq ?? 1,
    (file.usageSent?.seq ?? 0) + 1,
    ...file.ops.map((entry) => (entry.seq ?? 0) + 1),
  );
  const seen = new Set<number>();
  let upgraded = false;
  const entries = file.ops.map((entry): QueuedEntry => {
    if (entry.seq !== undefined && !seen.has(entry.seq)) {
      seen.add(entry.seq);
      return { ...entry, seq: entry.seq, sent: entry.sent ?? false };
    }
    upgraded = true;
    const seq = nextSeq;
    nextSeq += 1;
    return { ...entry, seq, sent: true };
  });
  return {
    file,
    entries,
    localDeletes: [...(file.localDeletes ?? [])],
    nextSeq,
    upgraded,
  };
}

async function writeOutbox(scopeDir: string, outbox: Outbox): Promise<void> {
  await writeMemorySyncOutbox(scopeDir, {
    ...outbox.file,
    nextSeq: outbox.nextSeq,
    ops: outbox.entries,
    localDeletes:
      outbox.localDeletes.length === 0 ? undefined : outbox.localDeletes,
  });
}

function locallyDeleted(outbox: Outbox): ReadonlySet<string> {
  return new Set(
    outbox.localDeletes.flatMap((pending) =>
      pending.replacedBy === undefined ? [pending.noteId] : [],
    ),
  );
}

function isRetired(
  outbox: Outbox,
  noteId: string,
  except: QueuedEntry | undefined,
): boolean {
  return (
    locallyDeleted(outbox).has(noteId) ||
    outbox.entries.some(
      (entry) => entry !== except && retires(entry.op, noteId),
    )
  );
}

function retirementOf(
  outbox: Outbox,
  entry: QueuedEntry,
  op: MemoryNoteOp,
): QueuedEntry[] {
  if (
    op.op !== 'replace' ||
    op.note.supersedes === undefined ||
    isRetired(outbox, op.note.supersedes, entry)
  ) {
    return [];
  }
  const seq = outbox.nextSeq;
  outbox.nextSeq += 1;
  return [
    {
      seq,
      queuedAt: entry.queuedAt,
      attempts: 0,
      sent: false,
      op: {
        op: 'tombstone',
        noteId: op.note.supersedes,
        deletedAt: entry.queuedAt,
      },
    },
  ];
}

const MAX_KEPT_NOTE_NAMES = 100;

const KEPT_NOTE_FOLDERS = ['inbox', 'inbox/.consolidated'];

async function keepNoteOnDevice(
  scopeDir: string,
  note: MemoryNote,
): Promise<void> {
  const path = join(scopeDir, note.fileKey);
  const occupant = await readMemoryText(path, scopeDir);
  if (
    occupant !== null &&
    (note.kind === 'import' || memoryNoteId(occupant) === note.noteId)
  ) {
    return;
  }
  if (
    note.kind === 'inbox' &&
    (await findInboxNote(scopeDir, note.noteId, KEPT_NOTE_FOLDERS)) !== null
  ) {
    return;
  }
  const content = renderPulledNote(note);
  const modified = new Date(note.modifiedAt);
  const times = { atime: modified, mtime: modified };
  const stem = path.slice(0, -'.md'.length);
  const suffix = note.noteId.slice(-10).toLowerCase();
  for (let attempt = 0; attempt < MAX_KEPT_NOTE_NAMES; attempt += 1) {
    const candidate =
      attempt === 0
        ? path
        : `${stem}-${suffix}${attempt === 1 ? '' : `-${attempt}`}.md`;
    try {
      await writeMemoryFileDurably(scopeDir, candidate, content, {
        replace: false,
        times,
      });
      return;
    } catch (error) {
      if (!isNodeError(error, 'EEXIST')) throw error;
    }
  }
  throw new Error('A memory note kept on this device has no free name');
}

export interface MemoryRetiredNoteFile {
  fileKey: string;
  content: string;
  replacement?: string;
}

interface EditReplacement {
  noteId: string;
  content: string | null;
  localOnly: boolean;
}

function replacementOf(
  outbox: Outbox,
  pending: LocalDelete,
): EditReplacement | null {
  const queued = outbox.entries.flatMap(({ op }) =>
    op.op !== 'tombstone' &&
    (pending.replacedBy === undefined
      ? op.note.supersedes === pending.noteId
      : op.note.noteId === pending.replacedBy)
      ? [op.note]
      : [],
  )[0];
  const noteId = pending.replacedBy ?? queued?.noteId;
  if (noteId === undefined) return null;
  const kept = pending.replacement;
  if (kept !== undefined && sha256Hex(kept.content) === kept.contentHash) {
    return {
      noteId,
      content: kept.content,
      localOnly: kept.localOnly === true,
    };
  }
  return {
    noteId,
    content: queued === undefined ? null : renderPulledNote(queued),
    localOnly: kept?.localOnly === true || queued === undefined,
  };
}

async function settleLocalChange(
  scopeDir: string,
  pending: LocalDelete,
  replacement: EditReplacement | null,
  localOnly: Set<string>,
): Promise<boolean> {
  const path = join(scopeDir, pending.fileKey);
  const content = await readMemoryText(path, scopeDir);
  const holding = content === null ? null : memoryNoteId(content);
  if (holding !== pending.noteId) {
    localOnly.delete(pending.noteId);
    if (replacement?.localOnly === true) {
      if (holding === replacement.noteId) localOnly.add(replacement.noteId);
      else localOnly.delete(replacement.noteId);
    }
    return true;
  }
  if (
    content !== null &&
    pending.contentHash !== undefined &&
    sha256Hex(content) !== pending.contentHash
  ) {
    localOnly.add(pending.noteId);
    if (replacement?.localOnly === true) localOnly.delete(replacement.noteId);
    return true;
  }
  if (replacement === null) {
    await assertMemoryPathContained(scopeDir, path);
    await assertMemoryScopeLockHeld();
    await assertMemoryAccessContained(scopeDir, path);
    await unlink(path).catch((error: unknown) => {
      if (!isNodeError(error, 'ENOENT')) throw error;
    });
    localOnly.delete(pending.noteId);
    return true;
  }
  if (replacement.content === null || pending.contentHash === undefined) {
    return false;
  }
  const expectedHash = pending.contentHash;
  const written = await replaceMemoryFileDurablyIfUnchanged(
    scopeDir,
    path,
    replacement.content,
    async () => {
      const current = await readMemoryText(path, scopeDir);
      return (
        current !== null &&
        memoryNoteId(current) === pending.noteId &&
        sha256Hex(current) === expectedHash
      );
    },
  );
  if (!written) {
    const current = await readMemoryText(path, scopeDir);
    const currentHolding = current === null ? null : memoryNoteId(current);
    if (currentHolding !== pending.noteId) {
      localOnly.delete(pending.noteId);
      if (replacement.localOnly) {
        if (currentHolding === replacement.noteId) {
          localOnly.add(replacement.noteId);
        } else {
          localOnly.delete(replacement.noteId);
        }
      }
      return true;
    }
    if (current !== null && sha256Hex(current) !== expectedHash) {
      localOnly.add(pending.noteId);
      if (replacement.localOnly) localOnly.delete(replacement.noteId);
      return true;
    }
    return false;
  }
  localOnly.delete(pending.noteId);
  if (replacement.localOnly) localOnly.add(replacement.noteId);
  return true;
}

interface LocalChangesSettled {
  changed: boolean;
  unsettledEdits: number;
}

async function finishLocalDeletes(
  scopeDir: string,
  outbox: Outbox,
  localOnly: Set<string>,
): Promise<LocalChangesSettled> {
  const pending = outbox.localDeletes;
  if (pending.length === 0) return { changed: false, unsettledEdits: 0 };
  const replacements = pending.map((entry) => replacementOf(outbox, entry));
  const left: LocalDelete[] = [];
  let unsettledEdits = 0;
  for (const [index, entry] of pending.entries()) {
    const replacement = replacements[index] ?? null;
    const followed =
      replacement !== null &&
      pending.some(
        (later, laterIndex) =>
          laterIndex > index &&
          later.noteId === entry.noteId &&
          later.fileKey === entry.fileKey &&
          replacements[laterIndex] !== null,
      );
    if (followed) {
      if (replacement.localOnly) localOnly.delete(replacement.noteId);
      continue;
    }
    try {
      if (await settleLocalChange(scopeDir, entry, replacement, localOnly)) {
        continue;
      }
      unsettledEdits += 1;
    } catch (error) {
      if (error instanceof LocalMemoryScopeLockLostError) throw error;
    }
    left.push(entry);
  }
  const changed = left.length !== pending.length;
  outbox.localDeletes = left;
  return { changed, unsettledEdits };
}

function pendingReplacements(outbox: Outbox): ReadonlySet<string> {
  return new Set(
    outbox.localDeletes.flatMap((pending) =>
      pending.replacedBy === undefined ? [] : [pending.replacedBy],
    ),
  );
}

function sameNoteIds(
  next: ReadonlySet<string>,
  previous: readonly string[],
): boolean {
  return next.size === previous.length && previous.every((id) => next.has(id));
}

export const MEMORY_LOCAL_EDIT_UNSETTLED_CODE = 'memory_local_edit_unsettled';

export async function settleMemoryLocalChanges(
  scopeDir: string,
  now: Date,
): Promise<number> {
  const state = await readMemorySyncState(scopeDir);
  if (state === undefined || state === null) return 0;
  const outbox = await readOutbox(scopeDir, state.binding).catch(
    (error: unknown) => {
      if (error instanceof MemorySyncOutboxUnreadableError) return null;
      throw error;
    },
  );
  if (outbox === null) return 0;
  const localOnly = new Set(state.localOnlyNoteIds);
  const { changed, unsettledEdits } = await finishLocalDeletes(
    scopeDir,
    outbox,
    localOnly,
  );
  const flagged =
    unsettledEdits > 0 &&
    state.lastError?.code !== MEMORY_LOCAL_EDIT_UNSETTLED_CODE;
  if (flagged || !sameNoteIds(localOnly, state.localOnlyNoteIds)) {
    await writeMemorySyncState(scopeDir, {
      ...state,
      localOnlyNoteIds: [...localOnly],
      ...(flagged
        ? {
            lastError: {
              code: MEMORY_LOCAL_EDIT_UNSETTLED_CODE,
              at: now.toISOString(),
            },
          }
        : {}),
    });
  }
  if (changed) await writeOutbox(scopeDir, outbox);
  return unsettledEdits;
}

export function finishMemoryLocalDeletes(
  scopeDir: string,
  now: Date,
): Promise<number> {
  return withMemoryWriteLock(scopeDir, () =>
    settleMemoryLocalChanges(scopeDir, now),
  );
}

function inPlaceOf(
  unsent: NoteWriteOp,
  next: Exclude<MemoryNoteOp, { op: 'put' }>,
): MemoryNoteOp | null {
  const retired = unsent.op === 'replace' ? unsent.note.supersedes : undefined;
  if (next.op === 'tombstone') {
    return retired === undefined
      ? null
      : { op: 'tombstone', noteId: retired, deletedAt: next.deletedAt };
  }
  return retired === undefined
    ? { op: 'put', note: next.note }
    : { op: 'replace', note: { ...next.note, supersedes: retired } };
}

function localDeleteOf(
  op: Exclude<MemoryNoteOp, { op: 'put' }>,
  cancelled: NoteWriteOp | null,
  retired: MemoryRetiredNoteFile | null,
): LocalDelete[] {
  const fileKey = retired?.fileKey ?? cancelled?.note.fileKey;
  const read = retired === null ? null : memoryNoteId(retired.content);
  const noteId =
    op.op === 'tombstone'
      ? (cancelled?.note.noteId ?? op.noteId)
      : (read ?? cancelled?.note.noteId ?? op.note.supersedes);
  if (noteId === undefined || fileKey === undefined) return [];
  const replacement = retired?.replacement;
  return [
    {
      noteId,
      fileKey,
      ...(retired === null ? {} : { contentHash: sha256Hex(retired.content) }),
      ...(op.op === 'tombstone'
        ? {}
        : {
            replacedBy: op.note.noteId,
            ...(replacement === undefined
              ? {}
              : {
                  replacement: {
                    contentHash: sha256Hex(replacement),
                    content: replacement,
                  },
                }),
          }),
    },
  ];
}

export async function queueMemoryNoteOp(
  scopeDir: string,
  binding: MemoryReplicaBinding,
  op: MemoryNoteOp,
  now: Date,
  retired: MemoryRetiredNoteFile | null,
): Promise<void> {
  const outbox = await readOutbox(scopeDir, binding);
  let queued: MemoryNoteOp | null = op;
  if (op.op !== 'put') {
    const replacedId = op.op === 'tombstone' ? op.noteId : op.note.supersedes;
    const index = outbox.entries.findIndex(
      (entry) =>
        !entry.sent &&
        entry.op.op !== 'tombstone' &&
        entry.op.note.noteId === replacedId,
    );
    const unsent = outbox.entries[index];
    let cancelled: NoteWriteOp | null = null;
    if (unsent !== undefined && unsent.op.op !== 'tombstone') {
      outbox.entries.splice(index, 1);
      queued = inPlaceOf(unsent.op, op);
      cancelled = unsent.op;
    }
    outbox.localDeletes.push(...localDeleteOf(op, cancelled, retired));
  }
  if (queued !== null) {
    outbox.entries.push({
      seq: outbox.nextSeq,
      queuedAt: now.toISOString(),
      attempts: 0,
      sent: false,
      op: queued,
    });
    outbox.nextSeq += 1;
  }
  await writeOutbox(scopeDir, outbox);
}

export async function dropQueuedMemoryNoteOp(
  scopeDir: string,
  binding: MemoryReplicaBinding,
  noteId: string,
): Promise<void> {
  const outbox = await readOutbox(scopeDir, binding);
  const kept = outbox.entries.filter(
    (entry) => entry.sent || opNoteId(entry.op) !== noteId,
  );
  if (kept.length === outbox.entries.length) return;
  await writeOutbox(scopeDir, { ...outbox, entries: kept });
}

export async function markMemoryNotesLocalOnly(
  scopeDir: string,
  noteIds: readonly string[],
): Promise<void> {
  const state = await readMemorySyncState(scopeDir);
  if (state === undefined || state === null) return;
  const added = noteIds.filter((id) => !state.localOnlyNoteIds.includes(id));
  if (added.length === 0) return;
  await writeMemorySyncState(scopeDir, {
    ...state,
    localOnlyNoteIds: [...state.localOnlyNoteIds, ...added],
  });
}

export async function keepMemoryNoteEditLocal(
  scopeDir: string,
  binding: MemoryReplicaBinding,
  edit: {
    noteId: string;
    fileKey: string;
    previousContent: string;
    replacementId: string;
    content: string;
  },
): Promise<void> {
  const outbox = await readOutbox(scopeDir, binding);
  outbox.localDeletes.push({
    noteId: edit.noteId,
    fileKey: edit.fileKey,
    contentHash: sha256Hex(edit.previousContent),
    replacedBy: edit.replacementId,
    replacement: {
      contentHash: sha256Hex(edit.content),
      content: edit.content,
      localOnly: true,
    },
  });
  await writeOutbox(scopeDir, outbox);
  await markMemoryNotesLocalOnly(scopeDir, [edit.replacementId]);
}

const PUSH_ENVELOPE_BYTES = 1024;

function nextBatch(
  entries: readonly QueuedEntry[],
  unwritten: ReadonlySet<string>,
): QueuedEntry[] {
  const batch: QueuedEntry[] = [];
  const ids = new Set<string>();
  let bytes = PUSH_ENVELOPE_BYTES;
  for (const entry of entries) {
    if (batch.length >= MEMORY_SYNC_LIMITS.pushOpsMax) break;
    const id = opNoteId(entry.op);
    if (ids.has(id) || unwritten.has(id)) break;
    const opBytes = memorySyncJsonBytes(entry.op) + 1;
    if (
      batch.length > 0 &&
      bytes + opBytes > MEMORY_SYNC_LIMITS.pushRequestMaxBytes
    ) {
      break;
    }
    batch.push(entry);
    ids.add(id);
    bytes += opBytes;
  }
  return batch;
}

function isHeldBack(op: MemoryNoteOp, origins: MemoryOriginPolicy): boolean {
  return (
    op.op !== 'tombstone' &&
    isMemoryNoteOriginBlocked(origins, op.note.origin.organizationId)
  );
}

export function takeMemoryPushBatch(
  scopeDir: string,
  blockedOrganizationIds: ReadonlySet<string>,
  maySend?: () => Promise<boolean>,
): Promise<MemoryPushBatch> {
  return withMemoryWriteLock(scopeDir, async () => {
    const state = await readMemorySyncState(scopeDir);
    if (state === undefined || state === null) return [];
    const outbox = await readOutbox(scopeDir, state.binding);
    const localOnly = new Set(state.localOnlyNoteIds);
    const deletedHere = locallyDeleted(outbox);
    const { changed: finished } = await finishLocalDeletes(
      scopeDir,
      outbox,
      localOnly,
    );
    const unwritten = pendingReplacements(outbox);
    const origins: MemoryOriginPolicy = {
      scopeKind: state.binding.kind,
      blockedOriginOrganizationIds: blockedOrganizationIds,
    };
    const held = outbox.entries.filter((entry) =>
      isHeldBack(entry.op, origins),
    );
    for (const entry of held) {
      const { op } = entry;
      if (
        op.op !== 'tombstone' &&
        !isRetired(outbox, op.note.noteId, entry) &&
        !deletedHere.has(op.note.noteId)
      ) {
        if (!unwritten.has(op.note.noteId)) {
          await keepNoteOnDevice(scopeDir, op.note);
        }
        localOnly.add(op.note.noteId);
      }
    }
    if (!sameNoteIds(localOnly, state.localOnlyNoteIds)) {
      await writeMemorySyncState(scopeDir, {
        ...state,
        localOnlyNoteIds: [...localOnly],
      });
    }
    if (held.length > 0) {
      outbox.entries = outbox.entries.flatMap((entry) =>
        held.includes(entry) ? retirementOf(outbox, entry, entry.op) : [entry],
      );
    }
    const next = nextBatch(outbox.entries, unwritten);
    const batch =
      next.length === 0 || maySend === undefined || (await maySend())
        ? next
        : [];
    const unsent = batch.filter((entry) => !entry.sent);
    for (const entry of unsent) entry.sent = true;
    if (held.length > 0 || unsent.length > 0 || outbox.upgraded || finished) {
      await writeOutbox(scopeDir, outbox);
    }
    return batch.map(({ seq, op }) => ({ seq, op }));
  });
}

async function findInboxNote(
  scopeDir: string,
  noteId: string,
  folders: readonly string[] = ['inbox'],
): Promise<string | null> {
  for (const folder of folders) {
    let names: string[];
    try {
      await assertMemoryAccessContained(scopeDir, join(scopeDir, folder));
      names = await readdir(join(scopeDir, folder));
    } catch (error) {
      if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) {
        continue;
      }
      throw error;
    }
    for (const name of names.filter(isMemoryMarkdownFileName)) {
      const content = await readMemoryText(
        join(scopeDir, folder, name),
        scopeDir,
      ).catch(() => null);
      if (content !== null && memoryNoteId(content) === noteId) {
        return `${folder}/${name}`;
      }
    }
  }
  return null;
}

export interface MemoryPushSettlement {
  acknowledged: number;
  keptLocal: number;
  rejectedCode: string | null;
  snapshotKeptReplayed: number;
}

function snapshotKeptAfterPush(
  kept: MemorySyncStateFile['snapshotKept'],
  sent: MemoryPushBatch,
  results: readonly MemoryNoteOpResult[],
  cursor: string | null,
): { kept: MemorySyncStateFile['snapshotKept']; replayed: number } {
  if (kept === undefined) return { kept, replayed: 0 };
  let replayed = 0;
  const notes = kept.notes.flatMap((entry) => {
    const op = sent.find(
      (candidate) =>
        candidate.op.op !== 'tombstone' &&
        candidate.op.note.noteId === entry.noteId,
    )?.op;
    const result = results.find(
      (candidate) => candidate.noteId === entry.noteId,
    );
    if (op === undefined || op.op === 'tombstone' || result === undefined) {
      return [entry];
    }
    if (result.outcome !== 'replayed' && result.outcome !== 'renamed') {
      return [];
    }
    replayed += 1;
    return [
      {
        ...entry,
        replayed: { contentHash: op.note.contentHash, cursor },
      },
    ];
  });
  return {
    kept: notes.length === 0 ? undefined : { ...kept, notes },
    replayed,
  };
}

export function settleMemoryPush(
  scopeDir: string,
  sent: MemoryPushBatch,
  results: readonly MemoryNoteOpResult[],
  now: Date,
  cursor: string | null = null,
): Promise<MemoryPushSettlement> {
  return withMemoryWriteLock(scopeDir, async () => {
    const state = await readMemorySyncState(scopeDir);
    if (state === undefined || state === null) {
      return {
        acknowledged: 0,
        keptLocal: 0,
        rejectedCode: null,
        snapshotKeptReplayed: 0,
      };
    }
    const outbox = await readOutbox(scopeDir, state.binding);
    const seqByNote = new Map(sent.map(({ seq, op }) => [opNoteId(op), seq]));
    const sentSeqs = new Set(sent.map(({ seq }) => seq));
    const settled = new Set<number>();
    const localOnly = new Set(state.localOnlyNoteIds);
    const deletedHere = locallyDeleted(outbox);
    await finishLocalDeletes(scopeDir, outbox, localOnly);
    const unwritten = pendingReplacements(outbox);
    const refused: Array<{ seq: number; op: NoteWriteOp }> = [];
    let rejectedCode: string | null = null;
    let keptLocal = 0;
    for (const result of results) {
      const seq = seqByNote.get(result.noteId);
      if (seq === undefined || settled.has(seq)) continue;
      settled.add(seq);
      if (result.outcome === 'renamed') {
        await renameNote(scopeDir, result.noteId, result.fileKey);
      } else if (result.outcome === 'deduplicated') {
        await removeDeduplicatedImport(scopeDir, sent, result.noteId, now);
      } else if (result.outcome === 'rejected') {
        rejectedCode = result.code;
        keptLocal += 1;
        const op = sent.find((candidate) => candidate.seq === seq)?.op;
        if (op !== undefined && op.op !== 'tombstone') {
          refused.push({ seq, op });
        }
      }
    }
    const retirements: QueuedEntry[] = [];
    for (const { seq, op } of refused) {
      const entry = outbox.entries.find((candidate) => candidate.seq === seq);
      if (
        !isRetired(outbox, op.note.noteId, entry) &&
        !deletedHere.has(op.note.noteId)
      ) {
        if (!unwritten.has(op.note.noteId)) {
          await keepNoteOnDevice(scopeDir, op.note);
        }
        localOnly.add(op.note.noteId);
      }
      if (entry !== undefined) {
        retirements.push(...retirementOf(outbox, entry, op));
      }
    }
    const snapshotKept = snapshotKeptAfterPush(
      state.snapshotKept,
      sent,
      results,
      cursor,
    );
    const next: MemorySyncStateFile = {
      ...state,
      snapshotKept: snapshotKept.kept,
      localOnlyNoteIds: [...localOnly],
      lastPushedAt: now.toISOString(),
      lastError:
        rejectedCode === null
          ? state.lastError
          : { code: rejectedCode, at: now.toISOString() },
    };
    await writeMemorySyncState(scopeDir, next);
    await writeOutbox(scopeDir, {
      ...outbox,
      entries: [
        ...outbox.entries.flatMap((entry) => {
          if (settled.has(entry.seq)) return [];
          return sentSeqs.has(entry.seq)
            ? [{ ...entry, attempts: entry.attempts + 1 }]
            : [entry];
        }),
        ...retirements,
      ],
    });
    return {
      acknowledged: settled.size - keptLocal,
      keptLocal,
      rejectedCode,
      snapshotKeptReplayed: snapshotKept.replayed,
    };
  });
}

async function renameNote(
  scopeDir: string,
  noteId: string,
  fileKey: string,
): Promise<void> {
  const current = await findInboxNote(scopeDir, noteId);
  if (current === null || current === fileKey) return;
  await moveWithoutReplacing(
    scopeDir,
    join(scopeDir, current),
    join(scopeDir, fileKey),
  ).catch((error: unknown) => {
    if (!isNodeError(error, 'EEXIST')) throw error;
  });
}

async function removeDeduplicatedImport(
  scopeDir: string,
  sent: MemoryPushBatch,
  noteId: string,
  now: Date,
): Promise<void> {
  const op = sent.find(
    (candidate) =>
      candidate.op.op !== 'tombstone' && candidate.op.note.noteId === noteId,
  )?.op;
  if (op === undefined || op.op === 'tombstone' || op.note.kind !== 'import') {
    return;
  }
  const path = join(scopeDir, op.note.fileKey);
  if ((await readMemoryText(path, scopeDir)) === op.note.body) {
    await assertMemoryScopeLockHeld();
    await assertMemoryPathContained(scopeDir, path);
    await unlink(path).catch((error: unknown) => {
      if (!isNodeError(error, 'ENOENT')) throw error;
    });
  }
  await retireImportNotes(scopeDir, new Set([noteId]), now.toISOString());
}

export async function readQueuedMemoryNoteOps(
  scopeDir: string,
  binding: MemoryReplicaBinding,
): Promise<readonly OutboxEntry[]> {
  return (await readOutbox(scopeDir, binding)).entries;
}

export async function recordMemoryUsageDeltas(
  scopeDir: string,
  binding: MemoryReplicaBinding,
  counts: ReadonlyMap<string, number>,
  usedAt: string,
  shouldContinue?: () => boolean | Promise<boolean>,
): Promise<boolean> {
  const write = async (): Promise<true> => {
    const outbox = await readOutbox(scopeDir, binding);
    const { usage } = outbox.file;
    for (const [fileKey, uses] of counts) {
      if (!isUsageFileKey(fileKey) || uses < 1) continue;
      const known = usage[fileKey];
      usage[fileKey] = {
        ...known,
        uses: (known?.uses ?? 0) + uses,
        lastUsedAt:
          known !== undefined && known.lastUsedAt > usedAt
            ? known.lastUsedAt
            : usedAt,
      };
    }
    await writeOutbox(scopeDir, outbox);
    return true;
  };
  return (await withMemoryWriteLock(scopeDir, write, shouldContinue)) ?? false;
}

function isUsageFileKey(fileKey: string): boolean {
  return (
    isMemoryDocumentPath(fileKey) ||
    MemoryNoteFileKeySchema.safeParse(fileKey).success
  );
}

export interface MemoryUsageDelta {
  fileKey: string;
  uses: number;
  lastUsedAt: string;
}

function withoutUsageSent(file: MemorySyncOutboxFile): MemorySyncOutboxFile {
  const next = { ...file };
  delete next.usageSent;
  return next;
}

export interface MemoryUsagePush {
  readonly seq: number;
  readonly deltas: readonly MemoryUsageDelta[];
}

export function takeMemoryUsagePush(
  scopeDir: string,
  binding: MemoryReplicaBinding,
  maySend?: () => Promise<boolean>,
): Promise<MemoryUsagePush | null> {
  return withMemoryWriteLock(scopeDir, async () => {
    const outbox = await readOutbox(scopeDir, binding);
    const inFlight = outbox.file.usageSent;
    if (inFlight !== undefined) {
      const deltas = inFlight.deltas.filter(({ fileKey }) =>
        isUsageFileKey(fileKey),
      );
      if (deltas.length > 0) {
        if (maySend !== undefined && !(await maySend())) return null;
        return { seq: inFlight.seq, deltas };
      }
    }
    const { usage } = outbox.file;
    const deltas: MemoryUsageDelta[] = [];
    for (const [fileKey, delta] of Object.entries(usage)) {
      if (!isUsageFileKey(fileKey)) {
        delete usage[fileKey];
        continue;
      }
      if (deltas.length >= MEMORY_SYNC_LIMITS.usageDeltasMax) break;
      const uses = Math.min(delta.uses, MEMORY_SYNC_LIMITS.usageDeltaUsesMax);
      deltas.push({ fileKey, uses, lastUsedAt: delta.lastUsedAt });
      if (delta.uses > uses)
        usage[fileKey] = { ...delta, uses: delta.uses - uses };
      else delete usage[fileKey];
    }
    const push = deltas.length > 0 ? { seq: outbox.nextSeq, deltas } : null;
    if (push !== null && maySend !== undefined && !(await maySend())) {
      return null;
    }
    if (push !== null) outbox.nextSeq += 1;
    if (push !== null || inFlight !== undefined) {
      const file = withoutUsageSent(outbox.file);
      await writeOutbox(scopeDir, {
        ...outbox,
        file: push === null ? file : { ...file, usageSent: push },
      });
    }
    return push;
  });
}

export function settleMemoryUsagePush(
  scopeDir: string,
  binding: MemoryReplicaBinding,
  seq: number,
): Promise<void> {
  return withMemoryWriteLock(scopeDir, async () => {
    const outbox = await readOutbox(scopeDir, binding);
    if (outbox.file.usageSent?.seq !== seq) return;
    await writeOutbox(scopeDir, {
      ...outbox,
      file: withoutUsageSent(outbox.file),
    });
  });
}
