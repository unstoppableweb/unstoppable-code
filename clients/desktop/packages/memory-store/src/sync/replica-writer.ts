import { lstat, readdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  MEMORY_INDEX_PATH,
  compareMemoryChangeCursors,
  isMemoryNoteOriginBlocked,
  memoryDocumentIdentity,
  type MemoryChange,
  type MemoryConflictReason,
  type MemoryDocument,
  type MemoryDocumentChange,
  type MemoryNoteRecord,
  type MemoryOriginPolicy,
  type MemoryRevisionRecord,
  type MemorySyncStateFile,
} from '@canopy/protocol/memory-sync';
import { recordMemoryEdit, withMemoryWriteLock } from '../edit-coordination';
import {
  isLiveImportEntry,
  readImportState,
  retireImportNotes,
  stampImportNotesConsolidated,
  writeImportState,
} from '@canopy/memory-store/import/ledger';
import {
  assertMemoryPathContained,
  assertMemoryScopeLockHeld,
  ensureOwnerOnlyMemoryDir,
  isMemoryMarkdownFileName,
  isNodeError,
  moveWithoutReplacing,
  readMemoryFile,
  readMemoryFileBytes,
  replaceMemoryFileIfUnchanged,
  sameMemoryFileContent,
  writeMemoryFileAtomically,
  writeMemoryFileDurably,
  type MemoryFileContent,
  assertMemoryAccessContained,
} from '@canopy/memory-store/memory-files';
import {
  memoryNoteId,
  readMemoryNoteFrontMatter,
} from '@canopy/memory-store/note-identity';
import { createLocalMemorySnapshot } from '@canopy/memory-store/snapshot-restore';
import {
  normalizeMemoryDocumentContent,
  type MemoryDocumentMerge,
} from '@canopy/memory-consolidation/document-merge';
import { queueConflictNotes } from './conflict-notes';
import { mergeMemoryDocumentOffMain } from './merge-runner';
import { inboxNoteBody, renderPulledNote } from './note-records';
import {
  readMemorySyncOutbox,
  readMemorySyncState,
  recordMemorySyncConflict,
  sha256Hex,
  writeMemorySyncState,
} from './replica-files';
import { memorySyncPrivateDir } from './replica-layout';

export class MemoryReplicaGapError extends Error {
  constructor(readonly reason: 'revision_gap' | 'cursor_mismatch' | 'state') {
    super(`The memory replica needs a snapshot (${reason})`);
    this.name = 'MemoryReplicaGapError';
  }
}

export interface MemoryReplicaWriteOptions {
  deviceId: string;
  deviceLabel: string;
  blockedOriginOrganizationIds: ReadonlySet<string>;
  now: () => Date;
}

export interface MemoryReplicaSnapshot {
  revision: number;
  cursor: string;
  documents: readonly MemoryDocument[];
  pendingNotes: readonly MemoryNoteRecord[];
}

export interface MemoryReplicaApplyResult {
  documentsChanged: number;
  notesWritten: number;
  notesRemoved: number;
  conflicts: number;
  merges: Record<MemoryDocumentMerge['kind'], number>;
  delaysMs: number[];
}

interface LocalNote {
  fileKey: string;
  path: string;
  archived: boolean;
  own: boolean;
  pendingImport: boolean;
  originOrganizationId: string | null;
}

interface OutboxNotes {
  readable: boolean;
  held: Set<string>;
  retired: Set<string>;
  unsettled: Set<string>;
}

type ReplicaFile =
  | { kind: 'document'; path: string; live: MemoryFileContent | null }
  | { kind: 'note'; noteId: string; local: LocalNote };

type SnapshotKept = NonNullable<MemorySyncStateFile['snapshotKept']>;

const IMPORT_SYNC_SOURCE_PREFIX = 'sync:';

const CONFLICTS_PREFIX = '.sync/conflicts/';

const MAX_PULLED_NOTE_NAMES = 100;

const MAX_FREE_NAMES = 100;

const MAX_LIVE_WRITE_ATTEMPTS = 5;

interface MergedSpelling {
  spelling: string;
  live: MemoryFileContent | null;
  kept: boolean;
}

function claimsFileKey(local: LocalNote): boolean {
  return !local.archived || local.pendingImport;
}

function emptyResult(): MemoryReplicaApplyResult {
  return {
    documentsChanged: 0,
    notesWritten: 0,
    notesRemoved: 0,
    conflicts: 0,
    merges: { theirs: 0, ours: 0, same: 0, merged: 0, conflict: 0 },
    delaysMs: [],
  };
}

async function readTextOrNull(
  scopeDir: string,
  path: string,
): Promise<string | null> {
  return (await readMemoryFileBytes(path, scopeDir))?.toString('utf8') ?? null;
}

async function exists(scopeDir: string, path: string): Promise<boolean> {
  await assertMemoryAccessContained(scopeDir, path);
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return false;
    throw error;
  }
}

async function markdownNames(
  scopeDir: string,
  directory: string,
): Promise<string[]> {
  await assertMemoryAccessContained(scopeDir, directory);
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && isMemoryMarkdownFileName(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) {
      return [];
    }
    throw error;
  }
}

export async function removeMemoryFile(
  scopeDir: string,
  path: string,
  unchanged?: () => Promise<boolean>,
): Promise<boolean> {
  await assertMemoryScopeLockHeld();
  if (unchanged !== undefined && !(await unchanged())) return false;
  await assertMemoryPathContained(scopeDir, dirname(path));
  await assertMemoryAccessContained(scopeDir, path);
  try {
    await unlink(path);
  } catch (error) {
    if (!isNodeError(error, 'ENOENT')) throw error;
  }
  return true;
}

function holds(
  scopeDir: string,
  path: string,
  expected: MemoryFileContent | null,
): () => Promise<boolean> {
  return async () =>
    sameMemoryFileContent(await readMemoryFile(path, scopeDir), expected);
}

async function copyHolds(
  scopeDir: string,
  path: string,
  live: Buffer,
): Promise<boolean> {
  return (await readMemoryFile(path, scopeDir))?.bytes.equals(live) === true;
}

async function otherSpellings(root: string, path: string): Promise<string[]> {
  if (path === MEMORY_INDEX_PATH) return [];
  const identity = memoryDocumentIdentity(path);
  return (await markdownNames(root, join(root, dirname(path))))
    .map((name) => `${dirname(path)}/${name}`)
    .filter(
      (other) => other !== path && memoryDocumentIdentity(other) === identity,
    );
}

async function isSameFile(left: string, right: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([
      lstat(left, { bigint: true }),
      lstat(right, { bigint: true }),
    ]);
    return a.dev === b.dev && a.ino === b.ino;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return false;
    throw error;
  }
}

export async function respellMemoryFile(
  scopeDir: string,
  source: string,
  target: string,
  expectedBytes?: Buffer,
): Promise<void> {
  await moveWithoutReplacing(
    scopeDir,
    source,
    target,
    expectedBytes === undefined ? {} : { expectedBytes },
  );
}

async function indexInboxNotes(
  scopeDir: string,
  deviceId: string,
  notes: Map<string, LocalNote>,
): Promise<void> {
  const folders = [
    { folder: 'inbox', archived: false },
    { folder: join('inbox', '.consolidated'), archived: true },
  ];
  for (const { folder, archived } of folders) {
    for (const name of await markdownNames(scopeDir, join(scopeDir, folder))) {
      const path = join(scopeDir, folder, name);
      const content = await readTextOrNull(scopeDir, path);
      const id = content === null ? null : memoryNoteId(content);
      if (content === null || id === null) continue;
      if (notes.get(id)?.archived === false) continue;
      const fields = readMemoryNoteFrontMatter(content)?.fields;
      const device = fields?.device;
      const origin = fields?.origin;
      notes.set(id, {
        fileKey: `inbox/${name}`,
        path,
        archived,
        own: typeof device !== 'string' || device === deviceId,
        pendingImport: false,
        originOrganizationId:
          typeof origin === 'object' ? (origin.organizationId ?? null) : null,
      });
    }
  }
}

async function indexImports(
  scopeDir: string,
  notes: Map<string, LocalNote>,
): Promise<void> {
  const imports = await readImportState(scopeDir);
  for (const [source, entry] of Object.entries(imports.sources)) {
    if (!isLiveImportEntry(entry) || entry.noteId === undefined) continue;
    const path = join(scopeDir, entry.stagedAs);
    const pendingImport = entry.consolidatedAt === undefined;
    const archived = !pendingImport || !(await exists(scopeDir, path));
    notes.set(entry.noteId, {
      fileKey: entry.stagedAs,
      path: archived
        ? join(scopeDir, 'imported', '.consolidated', basename(entry.stagedAs))
        : path,
      archived,
      own: !source.startsWith(IMPORT_SYNC_SOURCE_PREFIX),
      pendingImport,
      originOrganizationId: null,
    });
  }
}

async function indexLocalNotes(
  scopeDir: string,
  deviceId: string,
): Promise<Map<string, LocalNote>> {
  const notes = new Map<string, LocalNote>();
  await indexInboxNotes(scopeDir, deviceId, notes);
  await indexImports(scopeDir, notes);
  return notes;
}

function isImportFileKey(fileKey: string): boolean {
  return fileKey.startsWith('imported/');
}

function timestampSlug(at: Date): string {
  return at.toISOString().replace(/[-:.]/g, '');
}

async function moveToFreeName(
  scopeDir: string,
  source: string,
  directory: string,
): Promise<string> {
  await ensureOwnerOnlyMemoryDir(scopeDir, directory);
  const name = basename(source);
  const stem = name.endsWith('.md') ? name.slice(0, -3) : name;
  for (let attempt = 1; attempt <= MAX_FREE_NAMES; attempt += 1) {
    const destination = join(
      directory,
      attempt === 1 ? name : `${stem}-${attempt}.md`,
    );
    try {
      await moveWithoutReplacing(scopeDir, source, destination);
      return destination;
    } catch (error) {
      if (!isNodeError(error, 'EEXIST')) throw error;
    }
  }
  throw new Error(`No free name for ${name} in ${directory}`);
}

class ReplicaApply {
  private notes: Map<string, LocalNote> | null = null;
  private outboxNotes: OutboxNotes | null = null;
  private snapshotTaken = false;
  private editRecorded = false;
  private displacedDir: string | null = null;
  private readonly base: MemorySyncStateFile['baseDocuments'];
  keepLiveDocuments = false;
  readonly result = emptyResult();

  constructor(
    private readonly scopeDir: string,
    private readonly state: MemorySyncStateFile,
    private readonly options: MemoryReplicaWriteOptions,
  ) {
    this.base = { ...state.baseDocuments };
  }

  async noteIndex(): Promise<Map<string, LocalNote>> {
    this.notes ??= await indexLocalNotes(this.scopeDir, this.options.deviceId);
    return this.notes;
  }

  private async beforeDocumentWrite(): Promise<void> {
    if (!this.snapshotTaken) {
      this.snapshotTaken = true;
      await createLocalMemorySnapshot(
        this.scopeDir,
        'sync',
        this.options.now(),
      );
    }
    if (!this.editRecorded) {
      this.editRecorded = true;
      await recordMemoryEdit(this.scopeDir);
    }
  }

  private keepLocalOnly(noteId: string): void {
    if (!this.state.localOnlyNoteIds.includes(noteId)) {
      this.state.localOnlyNoteIds.push(noteId);
    }
  }

  private async recordConflict(
    path: string,
    ours: MemoryFileContent | null,
    theirsRevision: number,
    reason: MemoryConflictReason,
    spelling = path,
  ): Promise<void> {
    const kept = ours?.bytes ?? Buffer.alloc(0);
    if (await this.recordedCopyHolds(path, kept)) return;
    const at = this.options.now();
    const stem = spelling.slice(0, -'.md'.length);
    const oursFile =
      (await this.unrecordedCopyOf(stem, kept)) ??
      (await this.writeConflictCopy(`${stem}.${timestampSlug(at)}`, kept));
    const conflict = {
      path,
      detectedAt: at.toISOString(),
      theirsRevision,
      oursFile: `${CONFLICTS_PREFIX}${oursFile}`,
      reason,
      ...(ours === null ? { oursDeleted: true } : {}),
    };
    await recordMemorySyncConflict(this.scopeDir, conflict);
    this.state.conflicts.push(conflict);
    this.result.conflicts += 1;
  }

  private async recordedCopyHolds(
    path: string,
    live: Buffer,
  ): Promise<boolean> {
    for (const conflict of this.state.conflicts) {
      if (
        conflict.path === path &&
        conflict.oursFile.startsWith(CONFLICTS_PREFIX) &&
        (await copyHolds(
          this.scopeDir,
          join(this.scopeDir, conflict.oursFile),
          live,
        ))
      ) {
        return true;
      }
    }
    return false;
  }

  private async unrecordedCopyOf(
    stem: string,
    live: Buffer,
  ): Promise<string | null> {
    const slash = stem.lastIndexOf('/');
    const folder = stem.slice(0, slash + 1);
    const prefix = `${stem.slice(slash + 1)}.`;
    const recorded = new Set(
      this.state.conflicts.map((conflict) => conflict.oursFile),
    );
    const conflicts = memorySyncPrivateDir(this.scopeDir, 'conflicts');
    for (const name of await markdownNames(
      this.scopeDir,
      join(conflicts, folder),
    )) {
      const relative = `${folder}${name}`;
      if (
        name.startsWith(prefix) &&
        !recorded.has(`${CONFLICTS_PREFIX}${relative}`) &&
        (await copyHolds(this.scopeDir, join(conflicts, relative), live))
      ) {
        return relative;
      }
    }
    return null;
  }

  private async writeConflictCopy(name: string, live: Buffer): Promise<string> {
    const folder = memorySyncPrivateDir(this.scopeDir, 'conflicts');
    for (let attempt = 1; attempt <= MAX_FREE_NAMES; attempt += 1) {
      const relative = `${attempt === 1 ? name : `${name}-${attempt}`}.md`;
      try {
        await writeMemoryFileDurably(
          this.scopeDir,
          join(folder, relative),
          live,
          {
            replace: false,
          },
        );
        return relative;
      } catch (error) {
        if (!isNodeError(error, 'EEXIST')) throw error;
      }
    }
    throw new Error(`No free name for the conflict copy ${name}`);
  }

  private basePathFor(path: string): string {
    if (this.base[path] !== undefined) return path;
    const identity = memoryDocumentIdentity(path);
    return (
      Object.keys(this.base).find(
        (key) => memoryDocumentIdentity(key) === identity,
      ) ?? path
    );
  }

  private baseOf(
    path: string,
  ): MemorySyncStateFile['baseDocuments'][string] | undefined {
    return this.base[this.basePathFor(path)];
  }

  private async baseContent(path: string): Promise<string | null> {
    const key = this.basePathFor(path);
    if (this.base[key] === undefined) return null;
    return readTextOrNull(
      this.scopeDir,
      join(memorySyncPrivateDir(this.scopeDir, 'base'), key),
    );
  }

  private isWithheldHere(local: LocalNote): boolean {
    return (
      local.own &&
      isMemoryNoteOriginBlocked(
        {
          scopeKind: this.state.binding.kind,
          blockedOriginOrganizationIds:
            this.options.blockedOriginOrganizationIds,
        },
        local.originOrganizationId,
      )
    );
  }

  private async preservedElsewhere(file: ReplicaFile): Promise<boolean> {
    if (file.kind === 'document') {
      const base = this.baseOf(file.path);
      if (file.live === null) return base === undefined;
      const { text } = file.live;
      return (
        text !== null &&
        base !== undefined &&
        base.contentHash === sha256Hex(normalizeMemoryDocumentContent(text))
      );
    }
    const { noteId, local } = file;
    return !(
      this.state.localOnlyNoteIds.includes(noteId) ||
      (await this.outboxHolds(noteId, local)) ||
      (local.own && local.pendingImport) ||
      this.isWithheldHere(local)
    );
  }

  private async isLocalEdit(
    path: string,
    live: MemoryFileContent | null,
  ): Promise<boolean> {
    return !(await this.preservedElsewhere({ kind: 'document', path, live }));
  }

  private async mergeLocalEdit(
    path: string,
    live: MemoryFileContent | null,
    theirs: string | null,
    revision: number,
    spelling: string = path,
  ): Promise<{ keep: true } | { keep: false; content: string | null }> {
    const merge = await mergeMemoryDocumentOffMain(
      await this.baseContent(spelling),
      live?.text ?? null,
      theirs,
    );
    this.result.merges[merge.kind] += 1;
    switch (merge.kind) {
      case 'ours':
      case 'same':
        return { keep: true };
      case 'merged':
        return { keep: false, content: merge.content };
      case 'conflict':
        await this.recordConflict(path, live, revision, merge.reason, spelling);
        return { keep: false, content: theirs };
      case 'theirs':
        return { keep: false, content: theirs };
    }
  }

  private async writeLive(
    path: string,
    expected: MemoryFileContent | null,
    content: string | null,
  ): Promise<boolean> {
    await this.beforeDocumentWrite();
    const target = join(this.scopeDir, path);
    const unchanged = holds(this.scopeDir, target, expected);
    const written =
      content === null
        ? await removeMemoryFile(this.scopeDir, target, unchanged)
        : await replaceMemoryFileIfUnchanged(
            this.scopeDir,
            target,
            content,
            unchanged,
          );
    if (written) this.result.documentsChanged += 1;
    return written;
  }

  private async respellLive(
    from: string,
    to: string,
    live: MemoryFileContent,
  ): Promise<boolean> {
    await this.beforeDocumentWrite();
    try {
      await respellMemoryFile(
        this.scopeDir,
        join(this.scopeDir, from),
        join(this.scopeDir, to),
        live.bytes,
      );
    } catch (error) {
      if (isNodeError(error, 'EEXIST') || isNodeError(error, 'ECHANGED')) {
        return false;
      }
      throw error;
    }
    this.result.documentsChanged += 1;
    return true;
  }

  private forgetBase(path: string): void {
    const identity = memoryDocumentIdentity(path);
    for (const documents of [this.state.baseDocuments, this.base]) {
      for (const key of Object.keys(documents)) {
        if (memoryDocumentIdentity(key) === identity) delete documents[key];
      }
    }
  }

  private async readLive(
    path: string,
  ): Promise<{ spelling: string; live: MemoryFileContent | null }> {
    const live = await readMemoryFile(join(this.scopeDir, path), this.scopeDir);
    const prior = this.basePathFor(path);
    if (live !== null || prior === path) return { spelling: path, live };
    return {
      spelling: prior,
      live: await readMemoryFile(join(this.scopeDir, prior), this.scopeDir),
    };
  }

  private async settleSpellings(
    path: string,
    content: string,
    revision: number,
    merged: MergedSpelling | null,
  ): Promise<void> {
    const baseDir = memorySyncPrivateDir(this.scopeDir, 'base');
    for (const root of [this.scopeDir, baseDir]) {
      const target = join(root, path);
      const inReplica = root === this.scopeDir;
      for (const other of await otherSpellings(root, path)) {
        const source = join(root, other);
        if (inReplica && merged?.spelling === other && merged.kept) continue;
        if (await isSameFile(source, target)) {
          if (inReplica && this.keepLiveDocuments) continue;
          if (inReplica) await this.beforeDocumentWrite();
          await respellMemoryFile(this.scopeDir, source, target);
          continue;
        }
        if (inReplica) {
          await this.removeSpelling(path, other, content, revision, merged);
        } else {
          await removeMemoryFile(this.scopeDir, source);
        }
      }
    }
  }

  private async removeSpelling(
    path: string,
    other: string,
    content: string,
    revision: number,
    merged: MergedSpelling | null,
  ): Promise<void> {
    const source = join(this.scopeDir, other);
    for (let attempt = 0; attempt < MAX_LIVE_WRITE_ATTEMPTS; attempt += 1) {
      const ours = await readMemoryFile(source, this.scopeDir);
      if (ours === null) return;
      const edited =
        (ours.text === null ||
          normalizeMemoryDocumentContent(ours.text) !== content) &&
        !(
          merged?.spelling === other && sameMemoryFileContent(merged.live, ours)
        ) &&
        (await this.isLocalEdit(other, ours));
      if (edited && this.keepLiveDocuments) return;
      await this.beforeDocumentWrite();
      if (edited) {
        await this.recordConflict(path, ours, revision, 'overlap', other);
      }
      if (
        await removeMemoryFile(
          this.scopeDir,
          source,
          holds(this.scopeDir, source, ours),
        )
      ) {
        this.result.documentsChanged += 1;
        return;
      }
    }
  }

  async putDocument(
    path: string,
    content: string,
    contentHash: string,
    revision: number,
  ): Promise<void> {
    const merged = this.keepLiveDocuments
      ? null
      : await this.putLive(path, content, revision);
    await writeMemoryFileAtomically(
      this.scopeDir,
      join(memorySyncPrivateDir(this.scopeDir, 'base'), path),
      content,
    );
    await this.settleSpellings(path, content, revision, merged);
    this.forgetBase(path);
    const applied = { contentHash, changedInRevision: revision };
    this.state.baseDocuments[path] = applied;
    this.base[path] = applied;
  }

  private async putLive(
    path: string,
    content: string,
    revision: number,
  ): Promise<MergedSpelling | null> {
    let read = await this.readLive(path);
    for (let attempt = 0; attempt < MAX_LIVE_WRITE_ATTEMPTS; attempt += 1) {
      const { spelling, live } = read;
      if (live?.text === content && spelling === path) return null;
      const next = await this.decideLive(
        path,
        spelling,
        live,
        content,
        revision,
      );
      if (next.keep) {
        if (live === null || spelling === path) {
          return { spelling, live, kept: true };
        }
        if (await this.respellLive(spelling, path, live)) {
          return { spelling: path, live, kept: true };
        }
      } else if (
        (next.content === live?.text && spelling === path) ||
        (await this.writeLive(
          path,
          spelling === path ? live : null,
          next.content,
        ))
      ) {
        return { spelling, live, kept: false };
      }
      read = await this.readLive(path);
    }
    return { ...read, kept: true };
  }

  private async decideLive(
    path: string,
    spelling: string,
    live: MemoryFileContent | null,
    theirs: string | null,
    revision: number,
  ): Promise<{ keep: true } | { keep: false; content: string | null }> {
    if (live !== null && live.text === null) return { keep: true };
    if (!(await this.isLocalEdit(spelling, live))) {
      return { keep: false, content: theirs };
    }
    return this.mergeLocalEdit(path, live, theirs, revision, spelling);
  }

  private async deleteLive(
    path: string,
    spelling: string,
    revision: number,
  ): Promise<void> {
    for (let attempt = 0; attempt < MAX_LIVE_WRITE_ATTEMPTS; attempt += 1) {
      const live = await readMemoryFile(
        join(this.scopeDir, spelling),
        this.scopeDir,
      );
      if (live === null) return;
      const next = await this.decideLive(path, spelling, live, null, revision);
      if (next.keep || (await this.writeLive(spelling, live, next.content))) {
        return;
      }
    }
  }

  async deleteDocument(path: string, revision: number): Promise<void> {
    const baseDir = memorySyncPrivateDir(this.scopeDir, 'base');
    if (!this.keepLiveDocuments) {
      const target = join(this.scopeDir, path);
      for (const spelling of [
        path,
        ...(await otherSpellings(this.scopeDir, path)),
      ]) {
        const source = join(this.scopeDir, spelling);
        if (spelling !== path && (await isSameFile(source, target))) continue;
        await this.deleteLive(path, spelling, revision);
      }
    }
    for (const spelling of [path, ...(await otherSpellings(baseDir, path))]) {
      await removeMemoryFile(this.scopeDir, join(baseDir, spelling));
    }
    this.forgetBase(path);
  }

  async writePendingNote(note: MemoryNoteRecord): Promise<void> {
    const notes = await this.noteIndex();
    if (
      notes.has(note.noteId) ||
      this.state.localOnlyNoteIds.includes(note.noteId) ||
      (await this.outboxNoteIds()).retired.has(note.noteId)
    ) {
      return;
    }
    const content = renderPulledNote(note);
    const occupant = [...notes.entries()].find(
      ([, local]) => claimsFileKey(local) && local.fileKey === note.fileKey,
    );
    if (occupant !== undefined && occupant[0] === note.supersedes) {
      await this.removeNote(occupant[0], 'superseded');
    }
    const contentBytes = Buffer.from(content, 'utf8');
    const modified = new Date(note.modifiedAt);
    const times = { atime: modified, mtime: modified };
    let fileKey: string | null = null;
    let path = '';
    for (let round = 0; round < MAX_PULLED_NOTE_NAMES; round += 1) {
      const candidate = await this.freeFileKey(note, notes, content);
      const candidatePath = join(this.scopeDir, candidate);
      await ensureOwnerOnlyMemoryDir(this.scopeDir, dirname(candidatePath));
      try {
        await writeMemoryFileDurably(this.scopeDir, candidatePath, content, {
          replace: false,
          times,
        });
        fileKey = candidate;
        path = candidatePath;
        break;
      } catch (error) {
        if (!isNodeError(error, 'EEXIST')) throw error;
        const matched = await replaceMemoryFileIfUnchanged(
          this.scopeDir,
          candidatePath,
          content,
          async () =>
            (await readMemoryFileBytes(candidatePath, this.scopeDir))?.equals(
              contentBytes,
            ) === true,
          times,
        );
        if (matched) {
          fileKey = candidate;
          path = candidatePath;
          break;
        }
      }
    }
    if (fileKey === null) {
      throw new Error('A pulled memory note has no free name');
    }
    if (note.kind === 'import') await this.recordPulledImport(note, fileKey);
    notes.set(note.noteId, {
      fileKey,
      path,
      archived: false,
      own: note.device.deviceId === this.options.deviceId,
      pendingImport: note.kind === 'import',
      originOrganizationId: note.origin.organizationId,
    });
    this.result.notesWritten += 1;
  }

  private async freeFileKey(
    note: MemoryNoteRecord,
    notes: ReadonlyMap<string, LocalNote>,
    content: string,
  ): Promise<string> {
    const stem = note.fileKey.slice(0, -'.md'.length);
    const suffix = note.noteId.slice(-10).toLowerCase();
    for (let attempt = 0; attempt < MAX_PULLED_NOTE_NAMES; attempt += 1) {
      const candidate =
        attempt === 0
          ? note.fileKey
          : `${stem}-${suffix}${attempt === 1 ? '' : `-${attempt}`}.md`;
      const claimed = [...notes.values()].some(
        (local) => claimsFileKey(local) && local.fileKey === candidate,
      );
      if (claimed) continue;
      const path = join(this.scopeDir, candidate);
      if (
        !(await exists(this.scopeDir, path)) ||
        (await readTextOrNull(this.scopeDir, path).catch(() => null)) ===
          content
      ) {
        return candidate;
      }
    }
    throw new Error('A pulled memory note has no free name');
  }

  private async recordPulledImport(
    note: MemoryNoteRecord,
    fileKey: string,
  ): Promise<void> {
    const imports = await readImportState(this.scopeDir);
    const tool = note.importSource?.tool;
    imports.sources[`${IMPORT_SYNC_SOURCE_PREFIX}${note.noteId}`] = {
      fileHash: sha256Hex(note.body),
      importedAt: note.receivedAt,
      stagedAs: fileKey,
      modified: note.modifiedAt,
      noteId: note.noteId,
      ...(tool === 'claude-code' || tool === 'codex'
        ? { sourceTool: tool }
        : {}),
    };
    await writeImportState(this.scopeDir, imports);
  }

  private forgetLocalOnly(noteId: string): void {
    const index = this.state.localOnlyNoteIds.indexOf(noteId);
    if (index !== -1) this.state.localOnlyNoteIds.splice(index, 1);
  }

  async removeNote(
    noteId: string,
    reason: 'tombstoned' | 'superseded' | 'withheld' | 'purged',
  ): Promise<void> {
    const notes = await this.noteIndex();
    const local = notes.get(noteId);
    if (local === undefined) {
      this.forgetLocalOnly(noteId);
      return;
    }
    if (reason === 'withheld' && local.own) {
      if (!local.archived) this.keepLocalOnly(noteId);
      return;
    }
    if (
      !local.archived &&
      reason !== 'purged' &&
      this.state.localOnlyNoteIds.includes(noteId)
    ) {
      return;
    }
    if (!local.archived) {
      await removeMemoryFile(this.scopeDir, local.path);
      this.result.notesRemoved += 1;
    }
    notes.delete(noteId);
    this.forgetLocalOnly(noteId);
    if (isImportFileKey(local.fileKey)) await this.retireImports([noteId]);
  }

  private async retireImports(noteIds: readonly string[]): Promise<void> {
    await retireImportNotes(
      this.scopeDir,
      new Set(noteIds),
      this.options.now().toISOString(),
    );
  }

  async archiveNotes(
    noteIds: readonly string[],
    ownCommit = false,
  ): Promise<void> {
    if (noteIds.length === 0) return;
    const notes = await this.noteIndex();
    const consumedImports = new Set<string>();
    const changedHere = ownCommit
      ? new Set([
          ...(await this.outboxNoteIds()).unsettled,
          ...(this.currentSnapshotKept()?.notes ?? []).map(
            (entry) => entry.noteId,
          ),
        ])
      : new Set<string>();
    for (const noteId of noteIds) {
      const local = notes.get(noteId);
      if (local === undefined || changedHere.has(noteId)) continue;
      const imported = isImportFileKey(local.fileKey);
      if (imported && local.pendingImport) consumedImports.add(noteId);
      if (local.archived) continue;
      const destination = await moveToFreeName(
        this.scopeDir,
        local.path,
        join(this.scopeDir, imported ? 'imported' : 'inbox', '.consolidated'),
      );
      notes.set(noteId, { ...local, path: destination, archived: true });
    }
    await stampImportNotesConsolidated(
      this.scopeDir,
      consumedImports,
      this.options.now().toISOString(),
    );
    for (const noteId of consumedImports) {
      const local = notes.get(noteId);
      if (local !== undefined) {
        notes.set(noteId, { ...local, pendingImport: false });
      }
    }
  }

  async applyNotePut(note: MemoryNoteRecord): Promise<void> {
    if (note.state === 'pending') {
      const known = (await this.noteIndex()).has(note.noteId);
      await this.writePendingNote(note);
      if (!known && note.device.deviceId !== this.options.deviceId) {
        const delay =
          this.options.now().getTime() - Date.parse(note.receivedAt);
        if (Number.isFinite(delay))
          this.result.delaysMs.push(Math.max(0, delay));
      }
    } else if (note.state === 'consolidated') {
      await this.archiveNotes([note.noteId]);
    } else {
      await this.removeNote(note.noteId, note.state);
    }
  }

  async applyRevision(
    change: Extract<MemoryChange, { kind: 'revision' }>,
  ): Promise<void> {
    const { revision } = change;
    const pending = this.state.pendingCommit;
    const own = pending?.commitId === revision.commitId;
    if (own) this.state.pendingCommit = null;
    if (revision.revision <= this.state.baseRevision) return;
    if (revision.parentRevision !== this.state.baseRevision) {
      throw new MemoryReplicaGapError('revision_gap');
    }
    const keepLive = this.keepLiveDocuments;
    this.keepLiveDocuments ||= own && pending?.kind === 'manual_edit';
    try {
      for (const documentChange of change.changes) {
        await this.applyDocumentChange(documentChange, revision.revision);
      }
    } finally {
      this.keepLiveDocuments = keepLive;
    }
    await this.archiveNotes(change.consumedNoteIds, own);
    this.state.baseRevision = revision.revision;
  }

  private async applyDocumentChange(
    change: MemoryDocumentChange,
    revision: number,
  ): Promise<void> {
    if (change.op === 'put') {
      await this.putDocument(
        change.path,
        change.content,
        change.contentHash,
        revision,
      );
    } else {
      await this.deleteDocument(change.path, revision);
    }
  }

  async displaceUnlisted(
    snapshot: Pick<
      MemoryReplicaSnapshot,
      'revision' | 'cursor' | 'documents' | 'pendingNotes'
    >,
  ): Promise<void> {
    const listed = new Set(
      snapshot.documents.map((document) =>
        memoryDocumentIdentity(document.path),
      ),
    );
    const localDocuments = [
      MEMORY_INDEX_PATH,
      ...(
        await markdownNames(this.scopeDir, join(this.scopeDir, 'topics'))
      ).map((name) => `topics/${name}`),
    ];
    for (const path of localDocuments) {
      if (listed.has(memoryDocumentIdentity(path))) continue;
      const live = await readMemoryFile(
        join(this.scopeDir, path),
        this.scopeDir,
      );
      if (live === null) continue;
      const preserved = await this.preservedElsewhere({
        kind: 'document',
        path,
        live,
      });
      if (!preserved && this.baseOf(path) === undefined) continue;
      await this.beforeDocumentWrite();
      if (!preserved) {
        await this.recordConflict(path, live, snapshot.revision, 'overlap');
      }
      await this.displace(path);
      await removeMemoryFile(
        this.scopeDir,
        join(memorySyncPrivateDir(this.scopeDir, 'base'), path),
      );
      this.result.documentsChanged += 1;
    }
    const pending = new Set(snapshot.pendingNotes.map((note) => note.noteId));
    const notes = await this.noteIndex();
    const displaced: Array<[string, LocalNote]> = [];
    const vanished: Array<[string, LocalNote]> = [];
    const keptForOutbox: string[] = [];
    for (const [noteId, local] of notes) {
      if (pending.has(noteId) || !claimsFileKey(local)) continue;
      if (await this.preservedElsewhere({ kind: 'note', noteId, local })) {
        (local.archived ? vanished : displaced).push([noteId, local]);
      } else if (!local.archived && this.isWithheldHere(local)) {
        this.keepLocalOnly(noteId);
      } else if (await this.keptOnlyForOutbox(noteId, local)) {
        keptForOutbox.push(noteId);
      }
    }
    this.recordSnapshotKept(snapshot.cursor, keptForOutbox);
    await this.retireImports(
      [...displaced, ...vanished].flatMap(([noteId, local]) =>
        isImportFileKey(local.fileKey) ? [noteId] : [],
      ),
    );
    for (const [noteId] of vanished) notes.delete(noteId);
    for (const [noteId, local] of displaced) {
      await this.displace(local.fileKey);
      notes.delete(noteId);
      this.result.notesRemoved += 1;
    }
    const claimed = new Set(
      Object.values((await readImportState(this.scopeDir)).sources).flatMap(
        (entry) => (isLiveImportEntry(entry) ? [entry.stagedAs] : []),
      ),
    );
    for (const name of await markdownNames(
      this.scopeDir,
      join(this.scopeDir, 'imported'),
    )) {
      if (!claimed.has(`imported/${name}`))
        await this.displace(`imported/${name}`);
    }
  }

  private async displace(relative: string): Promise<void> {
    this.displacedDir ??= join(
      memorySyncPrivateDir(this.scopeDir, 'displaced'),
      timestampSlug(this.options.now()),
    );
    await moveToFreeName(
      this.scopeDir,
      join(this.scopeDir, relative),
      join(this.displacedDir, dirname(relative)),
    );
  }

  private async keptOnlyForOutbox(
    noteId: string,
    local: LocalNote,
  ): Promise<boolean> {
    if (
      local.archived ||
      isImportFileKey(local.fileKey) ||
      this.state.localOnlyNoteIds.includes(noteId)
    ) {
      return false;
    }
    const outbox = await this.outboxNoteIds();
    return outbox.readable && outbox.held.has(noteId);
  }

  private currentSnapshotKept(): SnapshotKept | undefined {
    const kept = this.state.snapshotKept;
    return kept !== undefined && kept.cursor === this.state.cursor
      ? kept
      : undefined;
  }

  private recordSnapshotKept(cursor: string, noteIds: string[]): void {
    const before = new Map(
      (this.currentSnapshotKept()?.notes ?? []).map((entry) => [
        entry.noteId,
        entry,
      ]),
    );
    this.state.snapshotKept =
      noteIds.length === 0
        ? undefined
        : {
            cursor,
            notes: noteIds.map((noteId) => before.get(noteId) ?? { noteId }),
          };
  }

  forgetSnapshotKept(noteIds: readonly string[]): void {
    const kept = this.currentSnapshotKept();
    if (kept === undefined) {
      this.state.snapshotKept = undefined;
      return;
    }
    const named = new Set(noteIds);
    this.state.snapshotKept = {
      ...kept,
      notes: kept.notes.filter((entry) => !named.has(entry.noteId)),
    };
  }

  async settleSnapshotKept(nextCursor: string): Promise<void> {
    const kept = this.currentSnapshotKept();
    if (kept === undefined) {
      this.state.snapshotKept = undefined;
      return;
    }
    const outbox = await this.outboxNoteIds();
    const left: SnapshotKept['notes'] = [];
    for (const entry of kept.notes) {
      const { replayed } = entry;
      const waiting =
        !outbox.readable ||
        outbox.held.has(entry.noteId) ||
        (replayed !== undefined &&
          replayed.cursor !== null &&
          (compareMemoryChangeCursors(nextCursor, replayed.cursor) ?? 0) < 0);
      if (waiting) {
        left.push(entry);
      } else if (replayed !== undefined) {
        await this.displaceReplayed(entry.noteId, replayed.contentHash);
      }
    }
    this.state.snapshotKept =
      left.length === 0 ? undefined : { cursor: nextCursor, notes: left };
  }

  private async displaceReplayed(
    noteId: string,
    contentHash: string,
  ): Promise<void> {
    const notes = await this.noteIndex();
    const local = notes.get(noteId);
    if (
      local === undefined ||
      local.archived ||
      this.state.localOnlyNoteIds.includes(noteId)
    ) {
      return;
    }
    if (this.isWithheldHere(local)) {
      this.keepLocalOnly(noteId);
      return;
    }
    const content = await readTextOrNull(this.scopeDir, local.path);
    if (content === null || memoryNoteId(content) !== noteId) return;
    const body = inboxNoteBody(content);
    if (body === null || sha256Hex(body) !== contentHash) {
      this.keepLocalOnly(noteId);
      return;
    }
    await this.displace(local.fileKey);
    notes.delete(noteId);
    this.result.notesRemoved += 1;
  }

  private async outboxHolds(
    noteId: string,
    local: LocalNote,
  ): Promise<boolean> {
    const outbox = await this.outboxNoteIds();
    return outbox.held.has(noteId) || (!outbox.readable && local.own);
  }

  private async outboxNoteIds(): Promise<OutboxNotes> {
    if (this.outboxNotes === null) {
      const outbox = await readMemorySyncOutbox(
        this.scopeDir,
        this.state.binding,
      );
      const ops = (outbox?.ops ?? []).map((entry) => entry.op);
      this.outboxNotes = {
        readable: outbox !== null,
        held: new Set([
          ...ops.flatMap((op) =>
            op.op === 'tombstone' ? [] : [op.note.noteId],
          ),
          ...(outbox?.localDeletes ?? []).map((pending) => pending.noteId),
        ]),
        unsettled: new Set(
          (outbox?.localDeletes ?? []).map((pending) => pending.noteId),
        ),
        retired: new Set(
          ops.flatMap((op) => {
            if (op.op === 'tombstone') return [op.noteId];
            return op.note.supersedes === undefined ? [] : [op.note.supersedes];
          }),
        ),
      };
    }
    return this.outboxNotes;
  }
}

async function readBoundState(scopeDir: string): Promise<MemorySyncStateFile> {
  const state = await readMemorySyncState(scopeDir);
  if (state === undefined || state === null) {
    throw new MemoryReplicaGapError('state');
  }
  return state;
}

async function queueConflictNotesAfterApply(
  scopeDir: string,
  state: MemorySyncStateFile,
  apply: ReplicaApply,
  options: MemoryReplicaWriteOptions,
): Promise<void> {
  if (apply.result.conflicts === 0) return;
  await queueConflictNotes(
    scopeDir,
    state.binding,
    { deviceId: options.deviceId, label: options.deviceLabel },
    options.now(),
  ).catch(() => 0);
}

export function applyMemoryReplicaSnapshot(
  scopeDir: string,
  snapshot: MemoryReplicaSnapshot,
  options: MemoryReplicaWriteOptions,
): Promise<MemoryReplicaApplyResult> {
  return withMemoryWriteLock(scopeDir, async () => {
    const state = await readBoundState(scopeDir);
    const apply = new ReplicaApply(scopeDir, state, options);
    state.baseDocuments = {};
    for (const document of snapshot.documents) {
      await apply.putDocument(
        document.path,
        document.content,
        document.contentHash,
        document.changedInRevision,
      );
    }
    for (const note of snapshot.pendingNotes) {
      await apply.writePendingNote(note);
    }
    await apply.displaceUnlisted(snapshot);
    await writeMemorySyncState(scopeDir, {
      ...state,
      cursor: snapshot.cursor,
      baseRevision: snapshot.revision,
      lastPulledAt: options.now().toISOString(),
    });
    await queueConflictNotesAfterApply(scopeDir, state, apply, options);
    return apply.result;
  });
}

export function applyMemoryReplicaChanges(
  scopeDir: string,
  page: {
    fromCursor: string;
    nextCursor: string;
    changes: readonly MemoryChange[];
  },
  options: MemoryReplicaWriteOptions,
): Promise<MemoryReplicaApplyResult> {
  return withMemoryWriteLock(scopeDir, async () => {
    const state = await readBoundState(scopeDir);
    if (state.cursor !== page.fromCursor) {
      throw new MemoryReplicaGapError('cursor_mismatch');
    }
    const apply = new ReplicaApply(scopeDir, state, options);
    for (const change of page.changes) {
      switch (change.kind) {
        case 'note_put':
          apply.forgetSnapshotKept([change.note.noteId]);
          await apply.applyNotePut(change.note);
          break;
        case 'note_removed':
          apply.forgetSnapshotKept([change.noteId]);
          await apply.removeNote(change.noteId, change.reason);
          break;
        case 'revision':
          apply.forgetSnapshotKept(change.consumedNoteIds);
          await apply.applyRevision(change);
          break;
        case 'scope_updated':
          break;
      }
    }
    await apply.settleSnapshotKept(page.nextCursor);
    await writeMemorySyncState(scopeDir, {
      ...state,
      cursor: page.nextCursor,
      lastPulledAt: options.now().toISOString(),
    });
    await queueConflictNotesAfterApply(scopeDir, state, apply, options);
    return apply.result;
  });
}

export function applyMemoryReplicaCommit(
  scopeDir: string,
  commit: {
    revision: MemoryRevisionRecord;
    changes: readonly MemoryDocumentChange[];
    consumedNoteIds: readonly string[];
    keepLiveDocuments: boolean;
  },
  options: MemoryReplicaWriteOptions,
): Promise<MemoryReplicaApplyResult> {
  return withMemoryWriteLock(scopeDir, async () => {
    const state = await readBoundState(scopeDir);
    const apply = new ReplicaApply(scopeDir, state, options);
    apply.keepLiveDocuments = commit.keepLiveDocuments;
    await apply.applyRevision({
      kind: 'revision',
      seq: '0',
      revision: commit.revision,
      changes: [...commit.changes],
      consumedNoteIds: [...commit.consumedNoteIds],
    });
    await writeMemorySyncState(scopeDir, state);
    await queueConflictNotesAfterApply(scopeDir, state, apply, options);
    return apply.result;
  });
}

export interface MemoryConsumableNote {
  noteId: string;
  contentHash: string | null;
}

export async function listConsumableNotes(
  scopeDir: string,
  origins: MemoryOriginPolicy,
): Promise<Map<string, MemoryConsumableNote>> {
  const state = await readBoundState(scopeDir);
  const outbox = await readMemorySyncOutbox(scopeDir, state.binding);
  const held = new Set([
    ...state.localOnlyNoteIds,
    ...(outbox?.ops ?? []).flatMap((entry) =>
      entry.op.op === 'tombstone'
        ? [entry.op.noteId]
        : [
            entry.op.note.noteId,
            ...(entry.op.note.supersedes === undefined
              ? []
              : [entry.op.note.supersedes]),
          ],
    ),
    ...(outbox?.localDeletes ?? []).map((pending) => pending.noteId),
    ...(state.snapshotKept?.cursor === state.cursor
      ? state.snapshotKept.notes.map((entry) => entry.noteId)
      : []),
  ]);
  const notes = new Map<string, MemoryConsumableNote>();
  for (const [noteId, local] of await indexLocalNotes(
    scopeDir,
    state.deviceId,
  )) {
    if (
      !local.archived &&
      local.fileKey.startsWith('inbox/') &&
      !held.has(noteId) &&
      (outbox !== null || !local.own) &&
      !isMemoryNoteOriginBlocked(origins, local.originOrganizationId)
    ) {
      notes.set(local.fileKey, { noteId, contentHash: null });
    }
  }
  const imports = await readImportState(scopeDir);
  for (const [source, entry] of Object.entries(imports.sources)) {
    if (
      source.startsWith(IMPORT_SYNC_SOURCE_PREFIX) &&
      isLiveImportEntry(entry) &&
      entry.consolidatedAt === undefined &&
      entry.noteId !== undefined &&
      !held.has(entry.noteId) &&
      (await exists(scopeDir, join(scopeDir, entry.stagedAs)))
    ) {
      notes.set(entry.stagedAs, {
        noteId: entry.noteId,
        contentHash: entry.fileHash,
      });
    }
  }
  return notes;
}
