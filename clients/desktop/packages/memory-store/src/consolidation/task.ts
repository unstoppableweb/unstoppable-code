import { MAX_UNUSED_DAYS } from '@canopy/memory-consolidation/limits';
import type { MemoryFirstEnableMergeRunner } from '../sync/engine';
import { normalizeMemoryDocumentContent } from '@canopy/memory-consolidation/document-merge';
import { memoryFileIdentity } from '@canopy/memory-consolidation/topic-identity';
import type { MemoryConsolidationApplyPlan } from '@canopy/memory-consolidation/run';
import type {
  MemoryDocumentChange,
  MemoryUsageAggregate,
} from '@canopy/protocol/memory-sync';
import {
  LOCAL_MEMORY_SYNCED_REFUSED_MESSAGE,
  LOCAL_MEMORY_SYNCED_SECRET_MESSAGE,
} from '@canopy/protocol/local-memory';
import type {
  LocalMemorySyncedConsolidation,
  LocalMemorySyncedNote,
} from '../sync/replica-hooks';
import { memoryNoteId } from '../note-identity';
import { localMemoryScopeHoldsState } from '../snapshot-restore';
import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type {
  ConsolidationImportMetadata,
  ConsolidationInput,
  ConsolidationInputFile,
  ConsolidationInputOmission,
  ConsolidationOutput,
  ConsolidationUsageStats,
} from '@canopy/memory-consolidation/input';
import {
  IMPORTS_INPUT_BUDGET_BYTES,
  INBOX_INPUT_BUDGET_BYTES,
  MAX_INBOX_FILES_PER_RUN,
  TOPICS_INPUT_BUDGET_BYTES,
} from '@canopy/memory-consolidation/limits';
import {
  logicalMemorySourcePath,
  promptEntryCostBytes,
  promptEntryFitsBudget,
  type MemoryImportSourceTool,
} from '@canopy/memory-consolidation/input-budget';
import { memoryConsolidationInputHashParts } from '@canopy/memory-consolidation/input-hash';
import {
  inspectMemoryLinks,
  mergeUnresolvedMemoryLinks,
} from '@canopy/memory-consolidation/link-health';
import { isMemoryIndexWithinLimits } from '@canopy/memory-consolidation/memory-index';
import { measureMemoryConsolidation } from '@canopy/memory-consolidation/metrics';
import {
  compareUsageForRetention,
  parseTimestamp,
} from '@canopy/memory-consolidation/pruning';
import { redactMemoryContent } from '@canopy/memory-consolidation/redaction';
import {
  runMemoryConsolidation,
  type MemoryConsolidationModelRequest,
  type MemoryConsolidationModelResponse,
  type MemoryConsolidationPorts,
  type MemoryConsolidationResult,
} from '@canopy/memory-consolidation/run';
import {
  isListedTopicName,
  topicIdentity,
  type ScopeTopicInventory,
} from '@canopy/memory-consolidation/topic-identity';
import {
  memoryEditRevision,
  recordMemoryEdit,
  withMemoryWriteLock,
} from '../edit-coordination';
import {
  recoverInvalidImportState,
  stampImportsConsolidated,
  type ImportStateStagedEntry,
} from '../import/ledger';
import {
  assertMemoryAccessContained,
  assertMemoryPathContained,
  assertMemoryScopeLockHeld,
  assertMemoryWriteAdmitted,
  ensureOwnerOnlyMemoryDir,
  isMemoryMarkdownFileName,
  moveWithoutReplacing,
  readMemoryFileBytes,
  readMemoryText,
  renameMemoryEntry,
  runWithMemoryWriteAdmission,
} from '../memory-files';
import type { LocalMemoryState } from '../memory-snapshots';
import {
  LOCAL_MEMORY_READ_ONLY_MESSAGE,
  LocalMemoryScopeReadOnlyError,
} from '../scope-manifest';
import {
  flushPendingMemoryUsageForScope,
  readUsage,
  usageEntryFor,
  type MemoryUsageEntry,
} from '../usage';
import { listPendingSources, type PendingSources } from './pending-sources';
import {
  LocalMemoryScopeChangedError,
  readLocalMemoryState,
  runVerifiedLocalMemoryWrite,
  saveLocalMemorySnapshot,
  type LocalMemoryWriteGuard,
  type StagedLocalMemoryFile,
} from '../snapshot-restore';
import { readConsolidationState, type ConsolidationTaskResult } from './state';
import { deleteStaleUsageRows } from './usage-cleanup';

/**
 * Thrown by a host model callback when Electron reports the helper provider is
 * signed out with no billing source (CAN-7062). Rethrown on a failed run so the
 * caller records `skipped` without consuming any input.
 */
export class HelperNoBillingSourceSignalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HelperNoBillingSourceSignalError';
  }
}

/**
 * Thrown by a host model callback when Electron re-checks preferences/model
 * policy inside the background helper queue and refuses execution (for example,
 * local memory was disabled while the task waited in queue).
 */
export class HelperRefusedSignalError extends Error {
  readonly result: 'skipped' | 'failed';

  constructor(result: 'skipped' | 'failed', message: string) {
    super(message);
    this.name = 'HelperRefusedSignalError';
    this.result = result;
  }
}

export interface RunDeviceLocalConsolidationOptions {
  readonly scopeDir: string;
  readonly model: (
    request: MemoryConsolidationModelRequest,
  ) => Promise<MemoryConsolidationModelResponse>;
  readonly shouldContinue?: () => boolean | Promise<boolean>;
  readonly snapshotBeforeWrite?: boolean;
  /**
   * Whether topic usage is fully visible to this process when validating prune
   * candidates. Set `false` when another process (for example, Electron chat
   * recall's `recordUsageSoon` batch) may hold unflushed topic usage so
   * pruning is conservatively vetoed. Defaults to `true`.
   */
  readonly allowTopicPruning?: boolean;
  readonly now?: Date;
  readonly warn?: (message: string, code: string) => void;
}

function isNodeError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

async function readTextOrEmpty(
  scopeDir: string,
  filePath: string,
): Promise<string> {
  return (await readMemoryText(filePath, scopeDir)) ?? '';
}

function usageStatsFor(
  usage: Map<string, MemoryUsageEntry>,
  fileKey: string,
  fallbackCreatedAt: string,
): ConsolidationUsageStats {
  const stats = usageEntryFor(usage, fileKey);
  return stats
    ? {
        usageCount: stats.usageCount,
        citationCount: stats.citationCount,
        usageSignalCount: stats.usageSignalCount,
        lastUsedAt: stats.lastUsedAt,
        createdAt: stats.createdAt,
      }
    : {
        usageCount: 0,
        lastUsedAt: null,
        createdAt: fallbackCreatedAt,
      };
}

async function readInputFile(
  scopeDir: string,
  fileKey: string,
  filename: string,
  content: string,
  usage: Map<string, MemoryUsageEntry>,
  importMetadata?: ConsolidationImportMetadata,
): Promise<ConsolidationInputFile | null> {
  try {
    const path = join(scopeDir, fileKey);
    await assertMemoryAccessContained(scopeDir, path);
    const info = await stat(path);
    const modifiedAt = info.mtime.toISOString();
    const fallbackCreatedAt = (
      info.birthtimeMs > 0 ? info.birthtime : info.mtime
    ).toISOString();
    const inputFile: ConsolidationInputFile = {
      fileKey,
      filename,
      content,
      modifiedAt,
      usage: usageStatsFor(usage, fileKey, fallbackCreatedAt),
    };
    return importMetadata ? { ...inputFile, importMetadata } : inputFile;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw error;
  }
}

interface ConsolidationInputCandidate {
  fileKey: string;
  filename: string;
  usage: ConsolidationUsageStats;
  totalBytes: number;
  importMetadata?: ConsolidationImportMetadata;
}

interface ConsolidationInputBatch {
  files: ConsolidationInputFile[];
  omitted: ConsolidationInputOmission;
}

interface ConsolidationImportInputBatch extends ConsolidationInputBatch {
  hashMaterials: Array<{
    fileKey: string;
    fileHash: string;
    repo?: string;
    modified?: string;
    sourceTool?: MemoryImportSourceTool;
  }>;
}

async function inspectInputFile(
  scopeDir: string,
  fileKey: string,
  filename: string,
  usage: Map<string, MemoryUsageEntry>,
  importSource?: {
    originalPath: string;
    entry: ImportStateStagedEntry;
  },
): Promise<ConsolidationInputCandidate | null> {
  try {
    const path = join(scopeDir, fileKey);
    await assertMemoryAccessContained(scopeDir, path);
    const info = await stat(path);
    const fallbackCreatedAt = (
      info.birthtimeMs > 0 ? info.birthtime : info.mtime
    ).toISOString();
    const candidate: ConsolidationInputCandidate = {
      fileKey,
      filename,
      usage: usageStatsFor(usage, fileKey, fallbackCreatedAt),
      totalBytes: info.size,
    };
    if (!importSource) return candidate;
    const sourceTool = importSource.entry.sourceTool ?? 'claude-code';
    return {
      ...candidate,
      importMetadata: {
        sourceTool,
        originalPath: redactMemoryContent(
          logicalMemorySourcePath(sourceTool, importSource.originalPath),
        ),
        sourceFilename: redactMemoryContent(
          basename(importSource.originalPath),
        ),
        ...(importSource.entry.repo ? { repo: importSource.entry.repo } : {}),
        modified: importSource.entry.modified ?? info.mtime.toISOString(),
      },
    };
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw error;
  }
}

async function materializeInputFile(
  scopeDir: string,
  candidate: ConsolidationInputCandidate,
  usage: Map<string, MemoryUsageEntry>,
): Promise<ConsolidationInputFile | null> {
  const content = await readTextOrEmpty(
    scopeDir,
    join(scopeDir, candidate.fileKey),
  );
  return readInputFile(
    scopeDir,
    candidate.fileKey,
    candidate.filename,
    content,
    usage,
    candidate.importMetadata,
  );
}

async function inspectInputFiles(
  scopeDir: string,
  entries: Array<{
    fileKey: string;
    filename: string;
    importSource?: { originalPath: string; entry: ImportStateStagedEntry };
  }>,
  usage: Map<string, MemoryUsageEntry>,
): Promise<ConsolidationInputCandidate[]> {
  const candidates: ConsolidationInputCandidate[] = [];
  for (const entry of entries) {
    const candidate = await inspectInputFile(
      scopeDir,
      entry.fileKey,
      entry.filename,
      usage,
      entry.importSource,
    );
    if (candidate !== null) candidates.push(candidate);
  }
  return candidates;
}

async function selectFilesWithinBudget(options: {
  scopeDir: string;
  usage: Map<string, MemoryUsageEntry>;
  candidates: ConsolidationInputCandidate[];
  budgetBytes: number;
  maxFiles: number;
  accepts?: (file: ConsolidationInputFile) => boolean;
  onOverBudget: 'stop' | 'skip';
}): Promise<ConsolidationInputBatch> {
  const files: ConsolidationInputFile[] = [];
  const omitted: ConsolidationInputOmission = {
    fileCount: 0,
    totalBytes: 0,
  };
  let includedBytes = 0;
  const omitRemaining = (fromIndex: number): void => {
    for (const remaining of options.candidates.slice(fromIndex)) {
      omitted.fileCount += 1;
      omitted.totalBytes += remaining.totalBytes;
    }
  };
  for (let index = 0; index < options.candidates.length; index += 1) {
    const candidate = options.candidates[index];
    if (!candidate) continue;
    if (files.length >= options.maxFiles) {
      omitRemaining(index);
      break;
    }
    if (includedBytes + candidate.totalBytes > options.budgetBytes) {
      if (
        options.onOverBudget === 'stop' &&
        candidate.totalBytes <= options.budgetBytes
      ) {
        omitRemaining(index);
        break;
      }
      omitted.fileCount += 1;
      omitted.totalBytes += candidate.totalBytes;
      continue;
    }
    const file = await materializeInputFile(
      options.scopeDir,
      candidate,
      options.usage,
    );
    if (file === null || options.accepts?.(file) === false) continue;
    const costBytes = promptEntryCostBytes(file);
    if (includedBytes + costBytes > options.budgetBytes) {
      omitted.fileCount += 1;
      omitted.totalBytes += costBytes;
      if (
        options.onOverBudget === 'stop' &&
        promptEntryFitsBudget(file, options.budgetBytes)
      ) {
        omitRemaining(index + 1);
        break;
      }
      continue;
    }
    files.push(file);
    includedBytes += costBytes;
  }
  return { files, omitted };
}

async function readInboxFiles(
  scopeDir: string,
  usage: Map<string, MemoryUsageEntry>,
  names: string[],
  accepts?: (file: ConsolidationInputFile) => boolean,
): Promise<ConsolidationInputBatch> {
  const candidates = await inspectInputFiles(
    scopeDir,
    names.map((filename) => ({ fileKey: `inbox/${filename}`, filename })),
    usage,
  );
  return selectFilesWithinBudget({
    scopeDir,
    usage,
    candidates,
    ...(accepts ? { accepts } : {}),
    budgetBytes: INBOX_INPUT_BUDGET_BYTES,
    maxFiles: MAX_INBOX_FILES_PER_RUN,
    onOverBudget: 'stop',
  });
}

async function readTopicFiles(
  scopeDir: string,
  usage: Map<string, MemoryUsageEntry>,
): Promise<ConsolidationInputBatch> {
  const topicsDir = join(scopeDir, 'topics');
  let names: string[];
  try {
    await assertMemoryAccessContained(scopeDir, topicsDir);
    const entries = await readdir(topicsDir, { withFileTypes: true });
    names = entries
      .filter((entry) => entry.isFile() && isMemoryMarkdownFileName(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      return {
        files: [],
        omitted: { fileCount: 0, totalBytes: 0 },
      };
    }
    throw error;
  }
  const eligibleNames = names.filter(isListedTopicName);
  const inspected = await inspectInputFiles(
    scopeDir,
    eligibleNames.map((name) => ({
      fileKey: `topics/${name}`,
      filename: name,
    })),
    usage,
  );
  return selectFilesWithinBudget({
    scopeDir,
    usage,
    candidates: [...inspected].sort(compareUsageForRetention),
    budgetBytes: TOPICS_INPUT_BUDGET_BYTES,
    maxFiles: Number.POSITIVE_INFINITY,
    onOverBudget: 'skip',
  });
}

function warnAboutUnusableImports(pending: PendingSources): void {
  if (pending.ledgerUnreadable) {
    process.emitWarning(
      'Unreadable local memory import ledger; skipping staged imports this run',
      { code: 'LOCAL_MEMORY_CONSOLIDATION_IMPORT_LEDGER_INVALID' },
    );
    return;
  }
  for (const filename of pending.unusableImports) {
    process.emitWarning(
      `Staged import imported/${filename} has no ledger entry; skipping it this run`,
      { code: 'LOCAL_MEMORY_CONSOLIDATION_IMPORT_ORPHANED' },
    );
  }
}

async function readImportFiles(
  scopeDir: string,
  usage: Map<string, MemoryUsageEntry>,
  pending: PendingSources,
  accepts?: (file: ConsolidationInputFile) => boolean,
): Promise<ConsolidationImportInputBatch> {
  warnAboutUnusableImports(pending);
  const entries = pending.imports.map((pendingImport) => ({
    fileKey: pendingImport.fileKey,
    filename: pendingImport.filename,
    importSource: {
      originalPath: pendingImport.originalPath,
      entry: pendingImport.entry,
    },
  }));
  const hashMaterials: ConsolidationImportInputBatch['hashMaterials'] =
    pending.imports.map(({ fileKey, entry }) => ({
      fileKey,
      fileHash: entry.fileHash,
      ...(entry.sourceTool ? { sourceTool: entry.sourceTool } : {}),
      ...(entry.repo ? { repo: entry.repo } : {}),
      ...(entry.modified ? { modified: entry.modified } : {}),
    }));
  const inspected = await inspectInputFiles(scopeDir, entries, usage);
  const oldestFirst = [...inspected].sort((left, right) => {
    const leftModified = left.importMetadata?.modified ?? null;
    const rightModified = right.importMetadata?.modified ?? null;
    return (
      parseTimestamp(leftModified) - parseTimestamp(rightModified) ||
      left.fileKey.localeCompare(right.fileKey)
    );
  });
  const selected = await selectFilesWithinBudget({
    scopeDir,
    usage,
    candidates: oldestFirst,
    ...(accepts ? { accepts } : {}),
    budgetBytes: IMPORTS_INPUT_BUDGET_BYTES,
    maxFiles: Number.POSITIVE_INFINITY,
    onOverBudget: 'stop',
  });
  return { ...selected, hashMaterials };
}

function hashInput(input: {
  memoryMd: string;
  topicFiles: ReadonlyArray<{ filename: string; content: string }>;
  inboxFiles: ConsolidationInputFile[];
  importFiles: ConsolidationInputFile[];
  importHashMaterials: ConsolidationImportInputBatch['hashMaterials'];
  unresolvedLinks?: readonly { source: string; target: string }[];
}): string {
  const hash = createHash('sha256');
  for (const part of memoryConsolidationInputHashParts({
    memoryMd: input.memoryMd,
    files: [
      ...input.topicFiles.map((topic) => ({
        fileKey: `topics/${topic.filename}`,
        content: topic.content,
      })),
      ...input.inboxFiles,
      ...input.importFiles,
    ],
    imports: input.importHashMaterials,
    unresolvedLinks: input.unresolvedLinks,
  })) {
    hash.update(part);
  }
  return hash.digest('hex');
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * A synced run may consume only the notes the cloud holds as pending: a note
 * still queued for sync, kept on this device, or an import never sent stays
 * for a later run.
 */
function consumablePending(
  pending: PendingSources,
  consumable: ReadonlyMap<string, LocalMemorySyncedNote> | undefined,
): PendingSources {
  if (consumable === undefined) return pending;
  return {
    ...pending,
    inboxFiles: pending.inboxFiles.filter((name) =>
      consumable.has(`inbox/${name}`),
    ),
    imports: pending.imports.filter((pendingImport) =>
      consumable.has(pendingImport.fileKey),
    ),
  };
}

/**
 * Whether a file holds the note the cloud holds pending under its key: an
 * inbox note by the ID in its content, an import by the hash of its body. A
 * file replaced after the listing was read is left for a later run.
 */
function holdsConsumableNote(
  consumable: ReadonlyMap<string, LocalMemorySyncedNote>,
): (file: ConsolidationInputFile) => boolean {
  return (file) => {
    const note = consumable.get(file.fileKey);
    if (note === undefined) return false;
    return note.contentHash === null
      ? memoryNoteId(file.content) === note.noteId
      : sha256Hex(file.content) === note.contentHash;
  };
}

export async function collectConsolidationInput(
  scopeDir: string,
  options: {
    readonly allowTopicPruning?: boolean;
    consumable?: ReadonlyMap<string, LocalMemorySyncedNote>;
  } = {},
): Promise<ConsolidationInput> {
  const memoryMd = await readTextOrEmpty(scopeDir, join(scopeDir, 'MEMORY.md'));
  const complete = await readLocalMemoryState(scopeDir);
  const state = await readConsolidationState(scopeDir);
  const health = inspectMemoryLinks({
    memoryMd,
    topicFiles: complete.topicFiles,
  });
  const linkHealth = {
    ...health,
    unresolvedLinks: mergeUnresolvedMemoryLinks(
      health.unresolvedLinks,
      state?.unresolvedLinks ?? [],
    ),
  };
  const { trackingSince, entries: usage } = await readUsage(scopeDir, {
    flush: false,
  });
  const effectiveTrackingSince =
    options.allowTopicPruning === false ? null : trackingSince;
  const pending = consumablePending(
    await listPendingSources(scopeDir),
    options.consumable,
  );
  const accepts =
    options.consumable === undefined
      ? undefined
      : holdsConsumableNote(options.consumable);
  const inbox = await readInboxFiles(
    scopeDir,
    usage,
    pending.inboxFiles,
    accepts,
  );
  const inboxFiles = inbox.files;
  const imports = await readImportFiles(scopeDir, usage, pending, accepts);
  const importFiles = imports.files;
  const indexWithinLimits = isMemoryIndexWithinLimits(memoryMd);
  if (
    inboxFiles.length === 0 &&
    importFiles.length === 0 &&
    imports.omitted.fileCount === 0 &&
    indexWithinLimits &&
    linkHealth.unresolvedLinks.length === 0 &&
    linkHealth.orphanTopics.length === 0 &&
    (linkHealth.pendingRepairCount ?? 0) === 0
  ) {
    return {
      memoryMd,
      allTopicFiles: complete.topicFiles,
      linkHealth,
      topicFiles: [],
      inboxFiles,
      importFiles,
      omittedInboxFiles: inbox.omitted,
      omittedImportFiles: imports.omitted,
      inputHash: hashInput({
        memoryMd,
        topicFiles: complete.topicFiles,
        inboxFiles,
        importFiles,
        importHashMaterials: imports.hashMaterials,
        unresolvedLinks: state?.unresolvedLinks,
      }),
      indexWithinLimits,
      usageTrackingSince: effectiveTrackingSince,
    };
  }

  const topics = await readTopicFiles(scopeDir, usage);
  const topicFiles = topics.files;
  return {
    memoryMd,
    allTopicFiles: complete.topicFiles,
    linkHealth,
    topicFiles,
    inboxFiles,
    importFiles,
    omittedTopicFiles: topics.omitted,
    omittedInboxFiles: inbox.omitted,
    omittedImportFiles: imports.omitted,
    inputHash: hashInput({
      memoryMd,
      topicFiles: complete.topicFiles,
      inboxFiles,
      importFiles,
      importHashMaterials: imports.hashMaterials,
      unresolvedLinks: state?.unresolvedLinks,
    }),
    indexWithinLimits,
    usageTrackingSince: effectiveTrackingSince,
  };
}

export async function readScopeTopicInventory(
  scopeDir: string,
): Promise<ScopeTopicInventory> {
  const topicsDir = join(scopeDir, 'topics');
  let entries: Dirent[];
  try {
    await assertMemoryAccessContained(scopeDir, topicsDir);
    entries = await readdir(topicsDir, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      return { names: [], identities: new Set() };
    }
    throw error;
  }
  return {
    names: entries
      .filter(
        (entry) =>
          entry.isFile() &&
          isMemoryMarkdownFileName(entry.name) &&
          isListedTopicName(entry.name),
      )
      .map((entry) => entry.name),
    identities: new Set(
      entries
        .filter((entry) => !entry.isDirectory())
        .map((entry) => topicIdentity(entry.name)),
    ),
  };
}

async function moveFileToConsolidated(
  scopeDir: string,
  file: ConsolidationInputFile,
  guard?: LocalMemoryWriteGuard,
): Promise<string | null> {
  const source = join(scopeDir, file.fileKey);
  const imported = file.fileKey.startsWith('imported/');
  const consolidatedDir = imported
    ? join(scopeDir, 'imported', '.consolidated')
    : join(scopeDir, 'inbox', '.consolidated');
  await ensureOwnerOnlyMemoryDir(scopeDir, consolidatedDir);
  const prefix = file.fileKey.startsWith('topics/') ? 'topic-' : '';
  const extensionIndex = file.filename.toLowerCase().lastIndexOf('.md');
  const stem =
    extensionIndex === -1
      ? file.filename
      : file.filename.slice(0, extensionIndex);
  let suffix = 1;
  while (true) {
    const destinationName =
      suffix === 1
        ? `${prefix}${file.filename}`
        : `${prefix}${stem}-${suffix}.md`;
    const destination = join(consolidatedDir, destinationName);
    try {
      await assertMemoryAccessContained(scopeDir, destination);
      await access(destination);
      suffix += 1;
      continue;
    } catch (error) {
      if (!isNodeError(error, 'ENOENT')) throw error;
    }
    try {
      if (guard) await guard.move(source, destination);
      else {
        const expectedBytes = Buffer.from(file.content, 'utf8');
        await renameMemoryEntry(scopeDir, source, destination, {
          beforeAttempt: async (attempt) => {
            await assertMemoryPathContained(scopeDir, consolidatedDir);
            await assertMemoryScopeLockHeld();
            await assertMemoryWriteAdmitted();
            await assertMemoryAccessContained(scopeDir, source);
            await assertMemoryAccessContained(scopeDir, destination);
            const currentBytes = await readMemoryFileBytes(source, scopeDir);
            if (currentBytes === null) {
              const missingError: NodeJS.ErrnoException = new Error(
                `${source} no longer exists`,
              );
              missingError.code = 'ENOENT';
              throw missingError;
            }
            if (!currentBytes.equals(expectedBytes)) {
              const changedError: NodeJS.ErrnoException = new Error(
                `${source} changed before archival`,
              );
              changedError.code = 'ECHANGED';
              throw changedError;
            }
            if (attempt > 0) {
              let destinationExists = false;
              try {
                await access(destination);
                destinationExists = true;
              } catch (error) {
                if (!isNodeError(error, 'ENOENT')) {
                  throw error;
                }
              }
              if (destinationExists) {
                const existsError: NodeJS.ErrnoException = new Error(
                  `${destination} already exists`,
                );
                existsError.code = 'EEXIST';
                throw existsError;
              }
            }
          },
        });
      }
      return destination;
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return null;
      if (!isNodeError(error, 'EEXIST')) throw error;
      suffix += 1;
    }
  }
}

interface CommittedFileWrite {
  targetPath: string;
  previousContent: string | null;
}

interface ArchivedInboxMove {
  sourcePath: string;
  destinationPath: string;
}

function emitRollbackWarning(error: unknown): void {
  process.emitWarning(error instanceof Error ? error.message : String(error), {
    code: 'LOCAL_MEMORY_CONSOLIDATION_ROLLBACK_FAILED',
  });
}

async function rollbackAppliedConsolidation(
  scopeDir: string,
  expected: readonly LocalMemoryState[],
  committed: CommittedFileWrite[],
  archived: ArchivedInboxMove[],
): Promise<void> {
  const topicsDir = join(scopeDir, 'topics');
  const isTopicMove = (move: ArchivedInboxMove): boolean =>
    dirname(move.sourcePath) === topicsDir;
  for (const move of [...archived].reverse()) {
    if (isTopicMove(move)) continue;
    try {
      await assertMemoryScopeLockHeld();
      await assertMemoryAccessContained(scopeDir, move.destinationPath);
      await assertMemoryAccessContained(scopeDir, move.sourcePath);
      await moveWithoutReplacing(
        scopeDir,
        move.destinationPath,
        move.sourcePath,
      );
    } catch (error) {
      emitRollbackWarning(error);
    }
  }
  try {
    await runVerifiedLocalMemoryWrite(scopeDir, expected, async (guard) => {
      const restores: Array<{
        targetPath: string;
        staged: StagedLocalMemoryFile | null;
      }> = [];
      for (const write of [...committed].reverse()) {
        restores.push({
          targetPath: write.targetPath,
          staged:
            write.previousContent === null
              ? null
              : await guard.stage(write.targetPath, write.previousContent),
        });
      }
      const attempt = async (change: () => Promise<unknown>): Promise<void> => {
        try {
          await change();
        } catch (error) {
          if (error instanceof LocalMemoryScopeChangedError) throw error;
          emitRollbackWarning(error);
        }
      };
      for (const move of [...archived].reverse()) {
        if (isTopicMove(move)) {
          await attempt(() =>
            guard.move(move.destinationPath, move.sourcePath),
          );
        }
      }
      for (const restore of restores) {
        const { staged } = restore;
        await attempt(() =>
          staged === null
            ? guard.remove(restore.targetPath)
            : guard.replace(staged),
        );
      }
    });
  } catch (error) {
    emitRollbackWarning(error);
  }
}

function consolidationTargetState(
  prior: LocalMemoryState,
  output: ConsolidationOutput,
  prunedTopics: ConsolidationInputFile[],
): LocalMemoryState {
  const written = output.topicFiles ?? [];
  const replaced = new Set([
    ...written.map((topic) => topicIdentity(topic.filename)),
    ...prunedTopics.map((file) => topicIdentity(file.filename)),
  ]);
  return {
    memoryMd: output.memoryMd,
    topicFiles: [
      ...prior.topicFiles.filter(
        (topic) => !replaced.has(topicIdentity(topic.filename)),
      ),
      ...written,
    ],
  };
}

async function revalidatePruneCandidates(
  scopeDir: string,
  snapshotTrackingSince: string | null,
  candidates: ConsolidationInputFile[],
): Promise<ConsolidationInputFile[]> {
  if (candidates.length === 0) return [];
  const current = await readUsage(scopeDir, { flush: false });
  if (
    current.trackingSince === null ||
    current.trackingSince !== snapshotTrackingSince
  ) {
    return [];
  }
  const validated: ConsolidationInputFile[] = [];
  for (const file of candidates) {
    let modifiedAt: string;
    try {
      const path = join(scopeDir, file.fileKey);
      await assertMemoryAccessContained(scopeDir, path);
      const info = await stat(path);
      modifiedAt = info.mtime.toISOString();
    } catch {
      continue;
    }
    const usageCount =
      usageEntryFor(current.entries, file.fileKey)?.usageCount ?? 0;
    if (
      modifiedAt !== file.modifiedAt ||
      usageCount !== file.usage.usageCount
    ) {
      continue;
    }
    validated.push(file);
  }
  return validated;
}

async function applyConsolidationOutput(
  scopeDir: string,
  guard: LocalMemoryWriteGuard,
  prior: LocalMemoryState,
  output: ConsolidationOutput,
  inboxFiles: ConsolidationInputFile[],
  importFiles: ConsolidationInputFile[],
  prunedTopics: ConsolidationInputFile[],
  usageTrackingSince: string | null,
  consolidatedAt: string,
): Promise<void> {
  const writes = [
    ...(output.topicFiles ?? []).map((topic) => ({
      targetPath: join(scopeDir, 'topics', topic.filename),
      content: topic.content,
    })),
    { targetPath: join(scopeDir, 'MEMORY.md'), content: output.memoryMd },
  ];

  const staged: StagedLocalMemoryFile[] = [];
  for (const write of writes) {
    staged.push(await guard.stage(write.targetPath, write.content));
  }

  const committed: CommittedFileWrite[] = [];
  const archived: ArchivedInboxMove[] = [];
  try {
    for (const file of staged) {
      const previousContent = await guard.replace(file);
      committed.push({ targetPath: file.targetPath, previousContent });
    }
    for (const file of inboxFiles) {
      const destinationPath = await moveFileToConsolidated(scopeDir, file);
      if (destinationPath !== null) {
        archived.push({
          sourcePath: join(scopeDir, file.fileKey),
          destinationPath,
        });
      }
    }
    const consolidatedImports: string[] = [];
    for (const file of importFiles) {
      const destinationPath = await moveFileToConsolidated(scopeDir, file);
      if (destinationPath !== null) {
        archived.push({
          sourcePath: join(scopeDir, file.fileKey),
          destinationPath,
        });
        consolidatedImports.push(file.fileKey);
      }
    }
    for (const file of prunedTopics) {
      const confirmedAtMove = await revalidatePruneCandidates(
        scopeDir,
        usageTrackingSince,
        [file],
      );
      if (confirmedAtMove.length === 0) continue;
      const destinationPath = await moveFileToConsolidated(
        scopeDir,
        file,
        guard,
      );
      if (destinationPath !== null) {
        archived.push({
          sourcePath: join(scopeDir, file.fileKey),
          destinationPath,
        });
      }
    }
    await stampImportsConsolidated(
      scopeDir,
      consolidatedImports,
      consolidatedAt,
    );
  } catch (error) {
    await runWithMemoryWriteAdmission(undefined, () =>
      rollbackAppliedConsolidation(
        scopeDir,
        [prior, consolidationTargetState(prior, output, prunedTopics)],
        committed,
        archived,
      ),
    );
    throw error;
  }
}

async function writableEditRevision(
  scopeDir: string,
  recoverLedger: boolean,
  shouldContinue?: () => boolean | Promise<boolean>,
): Promise<string | null | undefined> {
  try {
    return await withMemoryWriteLock(
      scopeDir,
      async () => {
        if (shouldContinue && !(await shouldContinue())) return undefined;
        await flushPendingMemoryUsageForScope(scopeDir, shouldContinue);
        if (recoverLedger) await recoverInvalidImportState(scopeDir);
        return memoryEditRevision(scopeDir);
      },
      shouldContinue,
    );
  } catch (error) {
    if (error instanceof LocalMemoryScopeReadOnlyError) return null;
    throw error;
  }
}

/**
 * Runs one device-local consolidation pass over `options.scopeDir` using
 * `@canopy/memory-consolidation/run`, delegating model generation to the
 * injected `options.model` port and applying results under the cross-process
 * scope write lock with a pre-write snapshot and compensating rollback.
 */
export async function runDeviceLocalConsolidation(
  options: RunDeviceLocalConsolidationOptions,
): Promise<ConsolidationTaskResult> {
  const editRevision = await writableEditRevision(
    options.scopeDir,
    true,
    options.shouldContinue,
  );
  if (editRevision === undefined) {
    return { status: 'cancelled', reason: 'cancelled' };
  }
  if (editRevision === null) {
    return { status: 'failed', reason: LOCAL_MEMORY_READ_ONLY_MESSAGE };
  }
  const allowTopicPruning = options.allowTopicPruning !== false;
  const priorState = await readLocalMemoryState(options.scopeDir);
  const input = await collectConsolidationInput(options.scopeDir, {
    allowTopicPruning,
  });

  const apply: MemoryConsolidationPorts['apply'] = async (plan) => {
    const applyUnderLock = async (): Promise<
      Awaited<ReturnType<MemoryConsolidationPorts['apply']>>
    > => {
      if ((await memoryEditRevision(options.scopeDir)) !== editRevision) {
        return false;
      }
      if (plan.writesDocuments) {
        await recordMemoryEdit(options.scopeDir);
        if (options.snapshotBeforeWrite !== false) {
          await saveLocalMemorySnapshot(
            options.scopeDir,
            priorState,
            'consolidation',
            plan.now,
          );
        }
        try {
          await runVerifiedLocalMemoryWrite(
            options.scopeDir,
            [priorState],
            (guard) =>
              applyConsolidationOutput(
                options.scopeDir,
                guard,
                priorState,
                plan.output,
                plan.consumedInboxFiles,
                plan.consumedImportFiles,
                plan.prunedTopics,
                input.usageTrackingSince,
                plan.now.toISOString(),
              ),
          );
        } catch (error) {
          if (error instanceof LocalMemoryScopeChangedError) return false;
          throw error;
        }
      }
      const committed = await readLocalMemoryState(options.scopeDir);
      return {
        tree: {
          memoryMd: committed.memoryMd ?? '',
          topicFiles: committed.topicFiles,
        },
      };
    };
    const applied = await withMemoryWriteLock(options.scopeDir, applyUnderLock);
    if (applied) {
      const usage = await readUsage(options.scopeDir, { flush: false });
      await deleteStaleUsageRows(options.scopeDir, usage.entries.keys());
    }
    return applied ?? false;
  };

  const refused: {
    error: HelperNoBillingSourceSignalError | HelperRefusedSignalError | null;
  } = {
    error: null,
  };
  const result: MemoryConsolidationResult = await runMemoryConsolidation(
    input,
    {
      model: async (request) => {
        try {
          return await options.model(request);
        } catch (error) {
          if (
            error instanceof HelperNoBillingSourceSignalError ||
            error instanceof HelperRefusedSignalError
          ) {
            refused.error = error;
          }
          throw error;
        }
      },
      ...(options.shouldContinue
        ? { shouldContinue: options.shouldContinue }
        : {}),
      listScopeTopics: () => readScopeTopicInventory(options.scopeDir),
      confirmPrunable: (candidates) =>
        allowTopicPruning
          ? revalidatePruneCandidates(
              options.scopeDir,
              input.usageTrackingSince,
              candidates,
            )
          : Promise.resolve([]),
      apply,
      warn:
        options.warn ??
        ((message, code): void => {
          process.emitWarning(message, { code });
        }),
      now: () => options.now ?? new Date(),
    },
  );
  if (refused.error !== null && result.status === 'failed') throw refused.error;
  if (result.metrics !== undefined) return result;
  const before = {
    memoryMd: priorState.memoryMd ?? '',
    topicFiles: priorState.topicFiles,
  };
  return {
    ...result,
    metrics: measureMemoryConsolidation(before, before, 0),
    linkHealth: input.linkHealth,
  };
}

/**
 * The document changes a complete commit of `output` over `prior` makes: a
 * put for every new or changed document and a delete for every topic the
 * output dropped or pruned (design §12.1 step 5). Documents are compared and
 * sent as the cloud holds them, with LF line endings: what a run keeps from
 * the replica may have been saved with CRLF.
 */
function consolidationChanges(
  prior: LocalMemoryState,
  output: ConsolidationOutput,
  prunedTopics: ConsolidationInputFile[],
): MemoryDocumentChange[] {
  const target = consolidationTargetState(prior, output, prunedTopics);
  const put = (path: string, content: string): MemoryDocumentChange => ({
    op: 'put',
    path,
    content,
    contentHash: sha256Hex(content),
  });
  const changes: MemoryDocumentChange[] = [];
  const memoryMd = normalizeMemoryDocumentContent(output.memoryMd);
  if (
    prior.memoryMd === null ||
    memoryMd !== normalizeMemoryDocumentContent(prior.memoryMd)
  ) {
    changes.push(put('MEMORY.md', memoryMd));
  }
  const priorTopics = new Map(
    prior.topicFiles.map((topic) => [topicIdentity(topic.filename), topic]),
  );
  const targetIdentities = new Set<string>();
  for (const topic of target.topicFiles) {
    const identity = topicIdentity(topic.filename);
    targetIdentities.add(identity);
    // A topic keeps its identity across a change of case; the cloud
    // replaces the version of that identity, so one put is the change.
    const before = priorTopics.get(identity);
    const content = normalizeMemoryDocumentContent(topic.content);
    if (
      before === undefined ||
      normalizeMemoryDocumentContent(before.content) !== content ||
      before.filename !== topic.filename
    ) {
      changes.push(put(`topics/${topic.filename}`, content));
    }
  }
  for (const [identity, topic] of priorTopics) {
    if (!targetIdentities.has(identity)) {
      changes.push({ op: 'delete', path: `topics/${topic.filename}` });
    }
  }
  return changes;
}

/** Whether the cloud would refuse a change as holding a secret (design §10.5). */
function holdsSecret(change: MemoryDocumentChange): boolean {
  return (
    change.op === 'put' &&
    redactMemoryContent(change.content) !== change.content
  );
}

/** A note a synced run read, as it read it: by file key, its ID and content hash. */
type PinnedInputs = ReadonlyMap<
  string,
  { noteId: string; contentHash: string }
>;

/**
 * The identity of every note and import in a synced run's input, taken
 * before generation from what the prompt holds, so the commit consumes
 * exactly those notes whatever their files hold by then.
 */
function pinInputs(
  input: ConsolidationInput,
  consumable: ReadonlyMap<string, LocalMemorySyncedNote>,
): PinnedInputs {
  const pinned = new Map<string, { noteId: string; contentHash: string }>();
  for (const file of [...input.inboxFiles, ...input.importFiles]) {
    const note = consumable.get(file.fileKey);
    if (note !== undefined) {
      pinned.set(file.fileKey, {
        noteId: note.noteId,
        contentHash: sha256Hex(file.content),
      });
    }
  }
  return pinned;
}

function consumedNoteIds(
  plan: MemoryConsolidationApplyPlan,
  pinned: PinnedInputs,
): string[] {
  return [...plan.consumedInboxFiles, ...plan.consumedImportFiles].flatMap(
    (file) => {
      const note = pinned.get(file.fileKey);
      return note === undefined ? [] : [note.noteId];
    },
  );
}

/**
 * Whether a pinned input is still the note it was, pending in the cloud as
 * far as this replica knows, with the bytes the run read.
 */
async function pinnedInputCurrent(
  scopeDir: string,
  fileKey: string,
  read: { noteId: string; contentHash: string },
  live: ReadonlyMap<string, LocalMemorySyncedNote>,
): Promise<boolean> {
  const note = live.get(fileKey);
  if (note?.noteId !== read.noteId) return false;
  if (note.contentHash !== null && note.contentHash !== read.contentHash) {
    return false;
  }
  const bytes = await readMemoryFileBytes(join(scopeDir, fileKey), scopeDir);
  return (
    bytes !== null &&
    createHash('sha256').update(bytes).digest('hex') === read.contentHash
  );
}

/**
 * Prune candidates the cloud's usage also shows unused (design §15), under
 * the local rule: the cloud must have tracked uses for the whole unused
 * window, and a use on any device keeps a topic.
 */
function unusedAcrossDevices(
  usage: MemoryUsageAggregate,
  candidates: ConsolidationInputFile[],
  now: Date,
): ConsolidationInputFile[] {
  const trackedMs =
    usage.trackingSince === null
      ? 0
      : now.getTime() - Date.parse(usage.trackingSince);
  if (!(trackedMs >= MAX_UNUSED_DAYS * 24 * 60 * 60 * 1_000)) return [];
  const used = new Set(
    usage.entries
      .filter((entry) => entry.usageCount > 0)
      .map((entry) => memoryFileIdentity(entry.fileKey)),
  );
  return candidates.filter(
    (file) => !used.has(memoryFileIdentity(file.fileKey)),
  );
}

export interface SyncModel {
  model: string;
  thinkingLevel?: string;
  generate: MemoryConsolidationPorts['model'];
  shouldContinue: () => boolean;
}

export async function consolidateReplica(
  scopeDir: string,
  synced: LocalMemorySyncedConsolidation,
  model: SyncModel,
): Promise<MemoryConsolidationResult> {
  const editRevision = await writableEditRevision(
    scopeDir,
    false,
    model.shouldContinue,
  );
  if (editRevision == null) return { status: 'cancelled', reason: 'cancelled' };
  const priorState = await readLocalMemoryState(scopeDir);
  const input = await collectConsolidationInput(scopeDir, {
    consumable: synced.consumable,
    allowTopicPruning: false,
  });
  const pinned = pinInputs(input, synced.consumable);
  // The local path's checks, for a commit the cloud cannot make stale: no
  // edit through the app, no other change to the index or a topic, and every
  // note the run read still pending here with the bytes it read.
  const inputsCurrent =
    (consolidation: LocalMemorySyncedConsolidation) => (): Promise<boolean> =>
      withMemoryWriteLock(scopeDir, async () => {
        if ((await memoryEditRevision(scopeDir)) !== editRevision) {
          return false;
        }
        if (!(await localMemoryScopeHoldsState(scopeDir, priorState))) {
          return false;
        }
        const live = await consolidation.listConsumable();
        for (const [fileKey, read] of pinned) {
          if (!(await pinnedInputCurrent(scopeDir, fileKey, read, live))) {
            return false;
          }
        }
        return model.shouldContinue() && consolidation.shouldContinue();
      });
  const commitSynced = async (
    consolidation: LocalMemorySyncedConsolidation,
    plan: MemoryConsolidationApplyPlan,
  ): Promise<boolean> => {
    const changes = plan.writesDocuments
      ? consolidationChanges(priorState, plan.output, plan.prunedTopics)
      : [];
    const consumed = consumedNoteIds(plan, pinned);
    if (changes.length === 0 && consumed.length === 0) return true;
    // The output is redacted, but the index line and sources a run keeps
    // come from the replica as it is, which may hold a local edit never
    // committed for its secret: nothing with a secret leaves the device.
    if (changes.some(holdsSecret)) {
      throw new Error(LOCAL_MEMORY_SYNCED_SECRET_MESSAGE);
    }
    const outcome = await consolidation.commit({
      consolidation: plan.consolidation,
      changes,
      consumedNoteIds: consumed,
      prunedTopicPaths: plan.writesDocuments
        ? plan.prunedTopics.map((topic) => topic.fileKey)
        : [],
      model: { modelId: model.model, thinkingLevel: model.thinkingLevel },
      inputHash: input.inputHash ?? null,
      inputsCurrent: inputsCurrent(consolidation),
    });
    if (outcome === 'refused') {
      throw new Error(LOCAL_MEMORY_SYNCED_REFUSED_MESSAGE);
    }
    if (outcome !== 'committed') return false;
    const usage = await readUsage(scopeDir);
    await deleteStaleUsageRows(scopeDir, usage.entries.keys());
    return true;
  };

  return runMemoryConsolidation(input, {
    model: model.generate,
    shouldContinue: () => synced.shouldContinue() && model.shouldContinue(),
    listScopeTopics: () => readScopeTopicInventory(scopeDir),
    confirmPrunable: async (candidates) =>
      unusedAcrossDevices(
        synced.usage,
        await revalidatePruneCandidates(
          scopeDir,
          input.usageTrackingSince,
          candidates,
        ),
        new Date(),
      ),
    apply: (plan) => commitSynced(synced, plan),
    warn: (_message, code) => process.emitWarning(code),
    now: () => new Date(),
  });
}

export async function previewMemoryMerge(
  input: ConsolidationInput,
  scopeTopics: ScopeTopicInventory,
  options: SyncModel,
): Promise<Awaited<ReturnType<MemoryFirstEnableMergeRunner>>> {
  const captured: { plan: MemoryConsolidationApplyPlan | null } = {
    plan: null,
  };
  const result = await runMemoryConsolidation(input, {
    model: options.generate,
    ...(options.shouldContinue
      ? { shouldContinue: options.shouldContinue }
      : {}),
    listScopeTopics: () => Promise.resolve(scopeTopics),
    confirmPrunable: () => Promise.resolve([]),
    apply: (next) => {
      captured.plan = next;
      return Promise.resolve(true);
    },
    warn: (_message, code) => process.emitWarning(code),
    now: () => new Date(),
  });
  const applied = captured.plan;
  if (applied === null || !applied.writesDocuments) {
    return {
      output: null,
      consumedFileKeys: [],
      model: null,
      reason: result.reason ?? result.status,
    };
  }
  return {
    output: applied.output,
    ...(result.metrics
      ? {
          consolidation: {
            result: result.status,
            metrics: result.metrics,
          },
        }
      : {}),
    consumedFileKeys: [
      ...applied.consumedInboxFiles,
      ...applied.consumedImportFiles,
    ].map((file) => file.fileKey),
    model: {
      modelId: options.model,
      ...(options.thinkingLevel === undefined
        ? {}
        : { thinkingLevel: options.thinkingLevel }),
    },
  };
}
