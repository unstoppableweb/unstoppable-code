import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import {
  INBOX_INPUT_BUDGET_BYTES,
  IMPORTS_INPUT_BUDGET_BYTES,
  MAX_INBOX_FILES_PER_RUN,
  TOPICS_INPUT_BUDGET_BYTES,
} from '@canopy/memory-consolidation/limits';
import {
  promptEntryCostBytes,
  promptEntryFitsBudget,
} from '@canopy/memory-consolidation/input-budget';
import { redactMemoryContent } from '@canopy/memory-consolidation/redaction';
import type {
  ConsolidationInput,
  ConsolidationInputFile,
  ConsolidationOutput,
} from '@canopy/memory-consolidation/input';
import { memoryConsolidationInputHashParts } from '@canopy/memory-consolidation/input-hash';
import { isMemoryIndexWithinLimits } from '@canopy/memory-consolidation/memory-index';
import {
  scopeTopicInventory,
  type ScopeTopicInventory,
} from '@canopy/memory-consolidation/topic-identity';
import {
  MEMORY_INDEX_PATH,
  MEMORY_SYNC_LIMITS,
  MemoryNoteFileKeySchema,
  MemoryNoteSchema,
  encodeMemoryUlid,
  isMemoryDocumentPath,
  isMemoryNoteOriginBlocked,
  memoryDocumentIdentity,
  memoryDocumentRefusal,
  portableFileNameIdentity,
  type MemoryDeviceRef,
  type MemoryDocument,
  type MemoryDocumentChange,
  type MemoryNote,
  type MemoryNoteOp,
  type MemoryNoteRecord,
  type MemoryOriginPolicy,
} from '@canopy/protocol/memory-sync';
import {
  isMemoryMarkdownFileName,
  isNodeError,
  readMemoryFile,
  assertMemoryAccessContained,
} from '@canopy/memory-store/memory-files';
import {
  memoryNoteId,
  withMemoryNoteScalarFields,
} from '@canopy/memory-store/note-identity';
import { listPendingSources } from '../consolidation/pending-sources';
import { inboxNoteToWire, renderPulledNote } from './note-records';
import { splitOnLinesWithinBudget } from './note-split';

export interface MemoryMergeDocument {
  path: string;
  content: string;
}

interface SourceFile {
  fileKey: string;
  content: string;
  modifiedAt: string;
}

export interface MemoryFirstEnableSource {
  documents: Array<MemoryMergeDocument & { modifiedAt: string }>;
  notes: SourceFile[];
  imports: SourceFile[];
  skipped: string[];
  notText: string[];
  fingerprint: string;
}

type ReadSourceFile =
  | { kind: 'file'; file: SourceFile }
  | { kind: 'not_text'; hash: string }
  | { kind: 'missing' };

async function readSourceFile(
  dir: string,
  fileKey: string,
): Promise<ReadSourceFile> {
  const path = join(dir, fileKey);
  const content = await readMemoryFile(path, dir);
  if (content === null) return { kind: 'missing' };
  if (content.text === null) {
    return {
      kind: 'not_text',
      hash: createHash('sha256').update(content.bytes).digest('hex'),
    };
  }
  await assertMemoryAccessContained(dir, path);
  const info = await stat(path);
  return {
    kind: 'file',
    file: {
      fileKey,
      content: content.text,
      modifiedAt: info.mtime.toISOString(),
    },
  };
}

async function topicNames(
  dir: string,
): Promise<{ files: string[]; others: string[] }> {
  let entries: Dirent[];
  await assertMemoryAccessContained(dir, join(dir, 'topics'));
  try {
    entries = await readdir(join(dir, 'topics'), { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) {
      return { files: [], others: [] };
    }
    throw error;
  }
  const markdown = entries
    .filter((entry) => isMemoryMarkdownFileName(entry.name))
    .sort((left, right) => left.name.localeCompare(right.name));
  return {
    files: markdown.filter((entry) => entry.isFile()).map((e) => e.name),
    others: markdown.filter((entry) => !entry.isFile()).map((e) => e.name),
  };
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalized(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\0/g, '');
}

export async function readFirstEnableSource(
  dir: string,
): Promise<MemoryFirstEnableSource> {
  await assertMemoryAccessContained(dir, dir);
  const documents: MemoryFirstEnableSource['documents'] = [];
  const notText: Array<[string, string]> = [];
  const skipped: string[] = [];
  const read = async (fileKey: string): Promise<SourceFile | null> => {
    const result = await readSourceFile(dir, fileKey);
    if (result.kind === 'not_text') {
      notText.push([fileKey, result.hash]);
      skipped.push(fileKey);
    }
    return result.kind === 'file' ? result.file : null;
  };
  const topics = await topicNames(dir);
  for (const name of topics.others) skipped.push(`topics/${name}`);
  const paths = [
    MEMORY_INDEX_PATH,
    ...topics.files.map((name) => `topics/${name}`),
  ];
  for (const path of paths) {
    const file = await read(path);
    if (file === null) continue;
    if (isMemoryDocumentPath(path) && file.content.trim().length > 0) {
      documents.push({
        path,
        content: normalized(file.content),
        modifiedAt: file.modifiedAt,
      });
    } else {
      skipped.push(path);
    }
  }
  const pending = await listPendingSources(dir);
  for (const name of pending.unusableImports) skipped.push(`imported/${name}`);
  const notes: SourceFile[] = [];
  for (const name of pending.inboxFiles) {
    const file = await read(`inbox/${name}`);
    if (file !== null) notes.push(file);
  }
  const imports: SourceFile[] = [];
  for (const entry of pending.imports) {
    const file = await read(entry.fileKey);
    if (file !== null) imports.push(file);
  }
  const fingerprint = sha256(
    JSON.stringify([
      documents.map((document) => [document.path, sha256(document.content)]),
      [...notes, ...imports].map((file) => [
        file.fileKey,
        sha256(file.content),
      ]),
      notText,
      [...skipped].sort(),
    ]),
  );
  return {
    documents,
    notes,
    imports,
    skipped,
    notText: notText.map(([fileKey]) => fileKey),
    fingerprint,
  };
}

export function hasDistinctDocumentIdentities(
  documents: readonly MemoryMergeDocument[],
): boolean {
  return (
    new Set(documents.map(({ path }) => memoryDocumentIdentity(path))).size ===
    documents.length
  );
}

export function hasFirstEnableSource(source: MemoryFirstEnableSource): boolean {
  return (
    source.documents.length > 0 ||
    source.notes.length > 0 ||
    source.imports.length > 0 ||
    source.skipped.length > 0
  );
}

export async function scopeFolderHasMemory(dir: string): Promise<boolean> {
  try {
    return hasFirstEnableSource(await readFirstEnableSource(dir));
  } catch (error) {
    if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) {
      return false;
    }
    throw error;
  }
}

function stableNoteId(seed: string, atMs: number): string {
  const randomness = createHash('sha256')
    .update(seed, 'utf8')
    .digest()
    .subarray(0, 10);
  return encodeMemoryUlid(Math.max(0, Math.floor(atMs)), randomness);
}

function importFileKey(
  path: string,
  noteId: string,
  part: number | null,
): string {
  const stem = path
    .replace(/\.md$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  const order = part === null ? '' : `-part-${String(part).padStart(2, '0')}`;
  return `imported/device-${stem || 'memory'}${order}-${noteId.slice(-6).toLowerCase()}.md`;
}

function importNote(
  device: MemoryDeviceRef,
  path: string,
  body: string,
  modifiedAt: string,
  part: number | null,
): MemoryNote | null {
  const contentHash = sha256(body);
  const noteId = stableNoteId(`${device.deviceId}\0${path}\0${contentHash}`, 0);
  const parsed = MemoryNoteSchema.safeParse({
    noteId,
    kind: 'import',
    fileKey: importFileKey(path, noteId, part),
    body,
    contentHash,
    createdAt: modifiedAt,
    modifiedAt,
    device,
    source: null,
    origin: { projectId: null, organizationId: null },
    importSource: {
      tool: 'canopy-device',
      originKey: sha256(
        `canopy-device\0${device.deviceId}\0${path}\0${contentHash}`,
      ),
      sourceFilename: basename(path).slice(0, 255),
      modifiedAt,
    },
  });
  return parsed.success ? parsed.data : null;
}

function importEntryCostBytes(body: string): number {
  const longest = 'n'.repeat(MEMORY_SYNC_LIMITS.fileNameMaxBytes);
  return promptEntryCostBytes({
    filename: longest,
    content: body,
    importMetadata: {
      sourceTool: 'claude-code',
      originalPath: longest,
      sourceFilename: longest,
      repo: longest,
      modified: new Date(0).toISOString(),
    },
  });
}

const MAX_IMPORT_NOTES = 64;

const SPLIT_RESEAL_MARGIN_BYTES = 256;

function importNoteBodies(path: string, content: string): string[] | null {
  const body = normalized(content);
  if (body.trim().length === 0) return null;
  if (importEntryCostBytes(body) <= IMPORTS_INPUT_BUDGET_BYTES) return [body];
  const text = redactMemoryContent(body);
  const lead = (index: number, count: number): string =>
    `Part ${index} of ${count} of ${path}.\n\n`;
  const overhead =
    importEntryCostBytes(lead(MAX_IMPORT_NOTES, MAX_IMPORT_NOTES)) +
    SPLIT_RESEAL_MARGIN_BYTES;
  for (
    let room = IMPORTS_INPUT_BUDGET_BYTES - overhead;
    room > 0;
    room = Math.floor(room / 2)
  ) {
    const pieces = splitOnLinesWithinBudget(text, room);
    if (pieces === null || pieces.length > MAX_IMPORT_NOTES) return null;
    const bodies = pieces.map((piece, index) =>
      redactMemoryContent(`${lead(index + 1, pieces.length)}${piece}`),
    );
    if (
      bodies.every(
        (part) => importEntryCostBytes(part) <= IMPORTS_INPUT_BUDGET_BYTES,
      )
    ) {
      return bodies;
    }
  }
  return null;
}

function importNotes(
  device: MemoryDeviceRef,
  path: string,
  content: string,
  modifiedAt: string,
): { notes: MemoryNote[]; skipped: number } {
  const bodies = importNoteBodies(path, content);
  if (bodies === null) return { notes: [], skipped: 1 };
  const notes: MemoryNote[] = [];
  let skipped = 0;
  for (const [index, body] of bodies.entries()) {
    const note = importNote(
      device,
      path,
      body,
      modifiedAt,
      bodies.length === 1 ? null : index + 1,
    );
    if (note === null) skipped += 1;
    else notes.push(note);
  }
  return { notes, skipped };
}

type NotePut = Extract<MemoryNoteOp, { op: 'put' }>;

export interface MemoryFirstEnableInboxNote {
  readonly content: string;
  readonly op: NotePut;
}

function inboxNote(
  device: MemoryDeviceRef,
  file: SourceFile,
): MemoryFirstEnableInboxNote | null {
  const content =
    memoryNoteId(file.content) === null
      ? withMemoryNoteScalarFields(file.content, {
          id: stableNoteId(
            `${device.deviceId}\0${file.fileKey}\0${sha256(file.content)}`,
            Date.parse(file.modifiedAt),
          ),
        })
      : file.content;
  const note = inboxNoteToWire({
    fileKey: file.fileKey,
    content,
    modifiedMs: Date.parse(file.modifiedAt),
    thisDevice: device,
  });
  return note === null ? null : { content, op: { op: 'put', note } };
}

export interface MemoryFirstEnableNotes {
  inbox: MemoryFirstEnableInboxNote[];
  imports: NotePut[];
  skipped: number;
  notText: number;
}

export function firstEnableNotes(
  source: MemoryFirstEnableSource,
  device: MemoryDeviceRef,
): MemoryFirstEnableNotes {
  const inbox: MemoryFirstEnableInboxNote[] = [];
  const imports: NotePut[] = [];
  let skipped = source.skipped.length;
  for (const file of source.notes) {
    const note = inboxNote(device, file);
    if (note === null) skipped += 1;
    else inbox.push(note);
  }
  for (const file of [
    ...source.documents.map((document) => ({
      fileKey: document.path,
      content: document.content,
      modifiedAt: document.modifiedAt,
    })),
    ...source.imports,
  ]) {
    const carried = importNotes(
      device,
      file.fileKey,
      file.content,
      file.modifiedAt,
    );
    skipped += carried.skipped;
    for (const note of carried.notes) imports.push({ op: 'put', note });
  }
  return { inbox, imports, skipped, notText: source.notText.length };
}

export interface MemoryFirstEnableUpload {
  documents: MemoryMergeDocument[];
  notes: NotePut[];
  asNotes: number;
  skipped: number;
}

export function firstEnableUpload(
  source: MemoryFirstEnableSource,
  device: MemoryDeviceRef,
): MemoryFirstEnableUpload {
  const upload: MemoryFirstEnableUpload = {
    documents: [],
    notes: [],
    asNotes: 0,
    skipped: 0,
  };
  for (const { path, content, modifiedAt } of source.documents) {
    if (memoryDocumentRefusal(path, content) === null) {
      upload.documents.push({ path, content });
      continue;
    }
    const carried = importNotes(device, path, content, modifiedAt);
    upload.skipped += carried.skipped;
    if (carried.notes.length > 0) upload.asNotes += 1;
    for (const note of carried.notes) upload.notes.push({ op: 'put', note });
  }
  return upload;
}

export const MemoryFirstEnableReviewSchema = z.object({
  documents: z.array(z.tuple([z.string().max(512), z.string().length(64)])),
  noteIds: z.array(z.string().max(64)),
  imports: z.array(z.tuple([z.string().max(512), z.string().length(64)])),
});
export type MemoryFirstEnableReview = z.output<
  typeof MemoryFirstEnableReviewSchema
>;

export function firstEnableReview(
  source: MemoryFirstEnableSource,
  device: MemoryDeviceRef,
): MemoryFirstEnableReview {
  return {
    documents: source.documents.map(({ path, content }) => [
      path,
      sha256(content),
    ]),
    noteIds: firstEnableNotes(source, device).inbox.map(
      ({ op }) => op.note.noteId,
    ),
    imports: source.imports.map(({ fileKey, content }) => [
      fileKey,
      sha256(content),
    ]),
  };
}

export function lateFirstEnableNotes(
  reviewed: MemoryFirstEnableReview,
  current: MemoryFirstEnableSource,
  device: MemoryDeviceRef,
  kind: 'upload' | 'merge' | 'keep',
): Pick<MemoryFirstEnableNotes, 'inbox' | 'imports'> {
  const known = new Set(reviewed.noteIds);
  const same = (path: string, hash: string): string => `${path}\0${hash}`;
  const reviewedDocuments = new Set(
    reviewed.documents.map(([path, hash]) => same(path, hash)),
  );
  const reviewedImports = new Set(
    reviewed.imports.map(([fileKey, hash]) => same(fileKey, hash)),
  );
  const late = firstEnableNotes(
    {
      documents: current.documents.filter(
        ({ path, content }) =>
          !reviewedDocuments.has(same(path, sha256(content))),
      ),
      notes: current.notes,
      imports:
        kind === 'upload'
          ? []
          : current.imports.filter(
              ({ fileKey, content }) =>
                !reviewedImports.has(same(fileKey, sha256(content))),
            ),
      skipped: [],
      notText: [],
      fingerprint: current.fingerprint,
    },
    device,
  );
  return {
    inbox: late.inbox.filter(({ op }) => !known.has(op.note.noteId)),
    imports: late.imports,
  };
}

export function isFirstEnableNoteHeldBack(
  op: MemoryNoteOp,
  origins: MemoryOriginPolicy,
): boolean {
  return (
    op.op !== 'tombstone' &&
    isMemoryNoteOriginBlocked(origins, op.note.origin.organizationId)
  );
}

function inputFile(
  fileKey: string,
  content: string,
  modifiedAt: string,
): ConsolidationInputFile {
  return {
    fileKey,
    filename: basename(fileKey),
    content,
    modifiedAt,
    usage: { usageCount: 0, lastUsedAt: null, createdAt: modifiedAt },
  };
}

function withinBudget(
  files: readonly ConsolidationInputFile[],
  budgetBytes: number,
  maxFiles = Number.POSITIVE_INFINITY,
): ConsolidationInputFile[] {
  const selected: ConsolidationInputFile[] = [];
  let used = 0;
  for (const file of files) {
    if (selected.length >= maxFiles) break;
    const cost = promptEntryCostBytes(file);
    if (!promptEntryFitsBudget(file, budgetBytes)) continue;
    if (used + cost > budgetBytes) break;
    selected.push(file);
    used += cost;
  }
  return selected;
}

export function noteFileKeyVariant(
  fileKey: string,
  noteId: string,
  attempt: number,
): string {
  const folder = fileKey.slice(0, fileKey.indexOf('/') + 1);
  const stem = fileKey.slice(folder.length, -'.md'.length);
  const suffix = `-${noteId.slice(-10).toLowerCase()}${attempt > 0 ? `-${attempt + 1}` : ''}`;
  const room = MEMORY_SYNC_LIMITS.fileNameMaxBytes - suffix.length - 3;
  const candidate = `${folder}${stem.slice(0, room)}${suffix}.md`;
  return MemoryNoteFileKeySchema.safeParse(candidate).success
    ? candidate
    : `${folder}note${suffix}.md`;
}

export function freeNoteFileKey(
  fileKey: string,
  noteId: string,
  taken: ReadonlySet<string>,
): string {
  let candidate = fileKey;
  for (
    let attempt = 0;
    taken.has(portableFileNameIdentity(candidate));
    attempt += 1
  ) {
    candidate = noteFileKeyVariant(fileKey, noteId, attempt);
  }
  return candidate;
}

async function noteIdsIn(
  scopeDir: string,
  folder: string,
  onName?: (name: string) => void,
): Promise<Set<string>> {
  const noteIds = new Set<string>();
  let entries: string[];
  await assertMemoryAccessContained(scopeDir, folder);
  try {
    entries = await readdir(folder);
  } catch (error) {
    if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) {
      return noteIds;
    }
    throw error;
  }
  for (const name of entries) {
    onName?.(name);
    if (!isMemoryMarkdownFileName(name)) continue;
    const content = await readMemoryFile(join(folder, name), scopeDir);
    const noteId =
      content === null || content.text === null
        ? null
        : memoryNoteId(content.text);
    if (noteId !== null) noteIds.add(noteId);
  }
  return noteIds;
}

export async function readReplicaInboxNotes(dir: string): Promise<{
  names: Set<string>;
  noteIds: Set<string>;
  consumedNoteIds: Set<string>;
}> {
  const names = new Set<string>();
  const pending = await noteIdsIn(dir, join(dir, 'inbox'), (name) =>
    names.add(portableFileNameIdentity(`inbox/${name}`)),
  );
  const consumedNoteIds = await noteIdsIn(
    dir,
    join(dir, 'inbox', '.consolidated'),
  );
  return {
    names,
    noteIds: new Set([...pending, ...consumedNoteIds]),
    consumedNoteIds,
  };
}

function noteFile(
  note: MemoryNote | MemoryNoteRecord,
  fileKey: string,
): ConsolidationInputFile {
  return inputFile(fileKey, renderPulledNote(note), note.modifiedAt);
}

export interface MemoryMergeInput {
  input: ConsolidationInput;
  scopeTopics: ScopeTopicInventory;
  noteIds: ReadonlyMap<string, string>;
  inputs: ReadonlyArray<{ noteId: string; organizationId: string | null }>;
}

export function firstEnableMergeInput(
  cloud: {
    documents: readonly MemoryDocument[];
    pendingNotes: readonly MemoryNoteRecord[];
  },
  ops: readonly MemoryNoteOp[],
  now: string,
  origins: MemoryOriginPolicy,
): MemoryMergeInput {
  const byId = new Map<string, MemoryNote | MemoryNoteRecord>();
  for (const note of cloud.pendingNotes) {
    if (!isMemoryNoteOriginBlocked(origins, note.origin.organizationId)) {
      byId.set(note.noteId, note);
    }
  }
  for (const op of ops) {
    if (
      op.op !== 'tombstone' &&
      !byId.has(op.note.noteId) &&
      !isFirstEnableNoteHeldBack(op, origins)
    ) {
      byId.set(op.note.noteId, op.note);
    }
  }
  const noteIds = new Map<string, string>();
  const originOf = new Map<string, string | null>();
  const taken = new Set<string>();
  const inbox: ConsolidationInputFile[] = [];
  const imports: ConsolidationInputFile[] = [];
  for (const note of [...byId.values()].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  )) {
    const key = freeNoteFileKey(note.fileKey, note.noteId, taken);
    taken.add(portableFileNameIdentity(key));
    noteIds.set(key, note.noteId);
    originOf.set(note.noteId, note.origin.organizationId);
    (note.kind === 'import' ? imports : inbox).push(noteFile(note, key));
  }
  const index = cloud.documents.find(
    (document) => document.path === MEMORY_INDEX_PATH,
  );
  const memoryMd = index?.content ?? '';
  const topics = cloud.documents
    .filter((document) => document.path !== MEMORY_INDEX_PATH)
    .map((document) => inputFile(document.path, document.content, now));
  const topicFiles = withinBudget(topics, TOPICS_INPUT_BUDGET_BYTES);
  const inboxFiles = withinBudget(
    inbox,
    INBOX_INPUT_BUDGET_BYTES,
    MAX_INBOX_FILES_PER_RUN,
  );
  const importFiles = withinBudget(imports, IMPORTS_INPUT_BUDGET_BYTES);
  const selected = new Set(
    [...inboxFiles, ...importFiles].map((file) => file.fileKey),
  );
  for (const fileKey of [...noteIds.keys()]) {
    if (!selected.has(fileKey)) noteIds.delete(fileKey);
  }
  const inputHash = createHash('sha256')
    .update(
      memoryConsolidationInputHashParts({
        memoryMd,
        files: [...topicFiles, ...inboxFiles, ...importFiles],
        imports: [],
      }).join(''),
      'utf8',
    )
    .digest('hex');
  const selectedTopics = new Set(topicFiles.map((file) => file.fileKey));
  const omittedTopics = topics.filter(
    (file) => !selectedTopics.has(file.fileKey),
  );
  return {
    input: {
      memoryMd,
      topicFiles,
      allTopicFiles: topics,
      inboxFiles,
      importFiles,
      omittedTopicFiles: {
        fileCount: omittedTopics.length,
        totalBytes: omittedTopics.reduce(
          (total, file) => total + promptEntryCostBytes(file),
          0,
        ),
      },
      inputHash,
      indexWithinLimits: isMemoryIndexWithinLimits(memoryMd),
      usageTrackingSince: null,
    },
    scopeTopics: scopeTopicInventory(
      topics.map((file) => basename(file.fileKey)),
    ),
    noteIds,
    inputs: [...noteIds.values()].map((noteId) => ({
      noteId,
      organizationId: originOf.get(noteId) ?? null,
    })),
  };
}

export function mergedDocuments(
  cloud: readonly MemoryMergeDocument[],
  output: ConsolidationOutput,
): MemoryMergeDocument[] {
  const byIdentity = new Map<string, MemoryMergeDocument>();
  for (const document of cloud) {
    byIdentity.set(memoryDocumentIdentity(document.path), document);
  }
  byIdentity.set(MEMORY_INDEX_PATH, {
    path: MEMORY_INDEX_PATH,
    content: output.memoryMd,
  });
  for (const topic of output.topicFiles ?? []) {
    const path = `topics/${topic.filename}`;
    if (!isMemoryDocumentPath(path)) continue;
    byIdentity.set(memoryDocumentIdentity(path), {
      path,
      content: topic.content,
    });
  }
  return [...byIdentity.values()].sort((left, right) =>
    left.path === MEMORY_INDEX_PATH
      ? -1
      : right.path === MEMORY_INDEX_PATH
        ? 1
        : left.path.localeCompare(right.path),
  );
}

export function documentChanges(
  before: readonly MemoryMergeDocument[],
  after: readonly MemoryMergeDocument[],
): MemoryDocumentChange[] {
  const prior = new Map(
    before.map((document) => [memoryDocumentIdentity(document.path), document]),
  );
  const changes: MemoryDocumentChange[] = [];
  const kept = new Set<string>();
  for (const document of after) {
    const identity = memoryDocumentIdentity(document.path);
    kept.add(identity);
    const previous = prior.get(identity);
    if (
      previous?.content !== document.content ||
      previous.path !== document.path
    ) {
      changes.push({
        op: 'put',
        path: document.path,
        content: document.content,
        contentHash: sha256(document.content),
      });
    }
  }
  for (const [identity, document] of prior) {
    if (!kept.has(identity))
      changes.push({ op: 'delete', path: document.path });
  }
  return changes;
}
