import { access, stat, unlink } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import {
  findChatHistoryProfileIndexLine,
  isChatHistoryProfileTopic,
} from '@canopy/memory-consolidation/chat-history-profile';
import {
  inspectImportState,
  isLiveImportEntry,
  replaceImportState,
  type ImportState,
  type ImportStateInspection,
  type ImportStateStagedEntry,
} from '../import/ledger';
import {
  assertMemoryAccessContained,
  assertMemoryPathContained,
  assertMemoryScopeLockHeld,
  ensureOwnerOnlyMemoryDir,
  LocalMemoryWriteAdmissionError,
  moveWithoutReplacing,
  readMemoryText,
  undoNewMemoryFile,
} from '../memory-files';
import {
  ARCHIVE_DIRNAME,
  isNodeError,
  listMarkdownFiles,
} from '../memory-replacement-files';
import { listTopicFilenames, type LocalMemoryState } from '../memory-snapshots';
import { memoryNoteId } from '../note-identity';
import { listPendingInboxNotes, listPendingSources } from './pending-sources';
import type { LocalMemoryWriteGuard } from '../snapshot-restore';
import type { ConsolidationTaskResult } from './state';

export const MAX_REBUILD_CONSOLIDATION_RUNS = 100;

const PRUNED_TOPIC_ARCHIVE_PREFIX = 'topic-';

export const REBUILD_IMPORT_LEDGER_UNREADABLE_REASON =
  "the record of imported memories couldn't be read, so nothing was changed";
export const REBUILD_IMPORT_LEDGER_MISSING_REASON =
  'the record of imported memories is missing, so nothing was changed';
export const REBUILD_IMPORTS_NOT_RECORDED_REASON =
  "some imported memories aren't in the record of imported memories yet, so nothing was changed";
export const REBUILD_SOURCES_UNREADABLE_REASON =
  "saved notes or imports couldn't be read, so nothing was changed";
export const REBUILD_SOURCES_NOT_RESTORED_REASON =
  "some saved notes or imports couldn't be put back, so nothing was changed";
export const REBUILD_IMPORTS_NOT_RESTAGED_REASON =
  "an imported memory couldn't be staged again from its original, so nothing was changed";
export const REBUILD_IMPORT_MOVED_REASON =
  "an imported memory no longer belongs in these memories, or its project's settings no longer allow it, so nothing was changed";
export const REBUILD_IMPORT_ORIGIN_UNKNOWN_REASON =
  "an imported memory doesn't record which project it came from, so its project's settings can't be checked and nothing was changed";
export const REBUILD_SOURCES_MISSING_REASON =
  'some saved notes or imports went missing before they were rebuilt';

export function rebuildUnrecoverableImportsReason(count: number): string {
  return count === 1
    ? 'an imported memory has no saved copy to rebuild from, so nothing was changed'
    : `${count} imported memories have no saved copy to rebuild from, so nothing was changed`;
}

export class RestageImportRefusedError extends Error {
  constructor(
    readonly kind: 'moved' | 'origin-unknown',
    message?: string,
  ) {
    super(
      message ??
        (kind === 'moved'
          ? REBUILD_IMPORT_MOVED_REASON
          : REBUILD_IMPORT_ORIGIN_UNKNOWN_REASON),
    );
    this.name = 'RestageImportRefusedError';
  }
}

export type RestageImportCallback = (request: {
  readonly sourcePath: string;
  readonly previous: ImportStateStagedEntry;
}) => Promise<{
  readonly entry: ImportStateStagedEntry;
  readonly stagedContent?: string;
}>;

export interface RestoredConsolidatedSources {
  inboxNotes: number;
  imports: number;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return false;
    throw error;
  }
}

function markdownStem(filename: string): string {
  return filename.slice(0, -'.md'.length);
}

interface SourceMove {
  from: string;
  to: string;
}

async function moveBack(scopeDir: string, move: SourceMove): Promise<void> {
  await moveWithoutReplacing(scopeDir, move.to, move.from);
}

async function restoreArchivedInboxNotes(
  scopeDir: string,
  moves: SourceMove[],
): Promise<Set<string>> {
  const inboxDir = join(scopeDir, 'inbox');
  const archiveDir = join(inboxDir, ARCHIVE_DIRNAME);
  const duplicates = new Set<string>();
  const archived = (await listMarkdownFiles(scopeDir, archiveDir)).filter(
    (name) => !name.startsWith(PRUNED_TOPIC_ARCHIVE_PREFIX),
  );
  if (archived.length === 0) return duplicates;
  await ensureOwnerOnlyMemoryDir(scopeDir, inboxDir);
  for (const filename of archived) {
    const source = join(archiveDir, filename);
    for (let suffix = 1; ; suffix += 1) {
      const candidate =
        suffix === 1 ? filename : `${markdownStem(filename)}-${suffix}.md`;
      const destination = join(inboxDir, candidate);
      try {
        await moveWithoutReplacing(scopeDir, source, destination);
        moves.push({ from: source, to: destination });
        break;
      } catch (error) {
        if (!isNodeError(error, 'EEXIST')) throw error;
      }
      const [archivedText, pendingText] = await Promise.all([
        readMemoryText(source, scopeDir),
        readMemoryText(destination, scopeDir),
      ]);
      if (archivedText !== null && archivedText === pendingText) {
        if (memoryNoteId(archivedText) === null) {
          duplicates.add(filename);
          break;
        }
        await assertMemoryPathContained(scopeDir, source);
        await assertMemoryScopeLockHeld();
        await unlink(source);
        moves.push({ from: source, to: destination });
        break;
      }
    }
  }
  return duplicates;
}

function archivedImportFor(
  archived: readonly string[],
  stagedFilename: string,
): string | null {
  const stem = markdownStem(stagedFilename);
  let best: { name: string; suffix: number } | null = null;
  for (const name of archived) {
    let suffix: number | null = null;
    if (name === stagedFilename) {
      suffix = 1;
    } else if (name.startsWith(`${stem}-`) && name.endsWith('.md')) {
      const tail = markdownStem(name).slice(stem.length + 1);
      if (/^[1-9]\d*$/.test(tail)) suffix = Number(tail);
    }
    if (suffix !== null && (best === null || suffix > best.suffix)) {
      best = { name, suffix };
    }
  }
  return best?.name ?? null;
}

export interface ImportRestage {
  sourcePath: string;
  entry: ImportStateStagedEntry;
}

export interface ImportRestorePlan {
  staged: string[];
  restores: Array<{ archived: string; stagedAs: string }>;
  restages: ImportRestage[];
  ledger: ImportState | null;
  originalLedger: string | null;
}

export type SourceRestorePlan =
  | { ok: true; imports: ImportRestorePlan }
  | { ok: false; reason: string };

async function sourceFileExists(sourcePath: string): Promise<boolean> {
  if (!isAbsolute(sourcePath)) return false;
  try {
    await access(sourcePath);
    return true;
  } catch {
    return false;
  }
}

function unmappedImportFileCount(
  ledger: ImportStateInspection,
  staged: readonly string[],
  archived: readonly string[],
): number {
  if (ledger.kind !== 'present') return staged.length + archived.length;
  const named = new Set<string>();
  for (const entry of Object.values(ledger.state.sources)) {
    if ('stagedAs' in entry) named.add(entry.stagedAs);
  }
  return staged.filter((filename) => !named.has(`imported/${filename}`)).length;
}

function unmappedImportsReason(ledger: ImportStateInspection): string {
  switch (ledger.kind) {
    case 'missing':
      return REBUILD_IMPORT_LEDGER_MISSING_REASON;
    case 'invalid':
      return REBUILD_IMPORT_LEDGER_UNREADABLE_REASON;
    case 'present':
      return REBUILD_IMPORTS_NOT_RECORDED_REASON;
  }
}

export async function planConsolidatedSourceRestore(
  scopeDir: string,
): Promise<SourceRestorePlan> {
  await listMarkdownFiles(scopeDir, join(scopeDir, 'inbox', ARCHIVE_DIRNAME));
  const archived = await listMarkdownFiles(
    scopeDir,
    join(scopeDir, 'imported', ARCHIVE_DIRNAME),
  );
  const staged = await listMarkdownFiles(scopeDir, join(scopeDir, 'imported'));
  const ledger = await inspectImportState(scopeDir);
  if (unmappedImportFileCount(ledger, staged, archived) > 0) {
    return { ok: false, reason: unmappedImportsReason(ledger) };
  }
  if (ledger.kind !== 'present') {
    return {
      ok: true,
      imports: {
        staged: [],
        restores: [],
        restages: [],
        ledger: null,
        originalLedger: null,
      },
    };
  }
  const state: ImportState = {
    version: 1,
    sources: { ...ledger.state.sources },
  };
  const restores: ImportRestorePlan['restores'] = [];
  const restages: ImportRestage[] = [];
  const claimed = new Set<string>();
  let unrecoverable = 0;
  let changed = false;
  for (const [sourcePath, entry] of Object.entries(ledger.state.sources)) {
    if (!('stagedAs' in entry)) continue;
    const { consolidatedAt, ...pendingEntry } = entry;
    if (await exists(join(scopeDir, entry.stagedAs))) {
      if (consolidatedAt !== undefined) {
        state.sources[sourcePath] = pendingEntry;
        changed = true;
      }
      continue;
    }
    const copy = archivedImportFor(
      archived.filter((name) => !claimed.has(name)),
      basename(entry.stagedAs),
    );
    if (copy !== null) {
      claimed.add(copy);
      restores.push({ archived: copy, stagedAs: entry.stagedAs });
      state.sources[sourcePath] = pendingEntry;
      changed = true;
    } else if (consolidatedAt !== undefined) {
      if (!(await sourceFileExists(sourcePath))) {
        unrecoverable += 1;
        continue;
      }
      restages.push({ sourcePath, entry });
    }
  }
  if (unrecoverable > 0) {
    return {
      ok: false,
      reason: rebuildUnrecoverableImportsReason(unrecoverable),
    };
  }
  return {
    ok: true,
    imports: {
      staged: staged.map((filename) => `imported/${filename}`),
      restores,
      restages,
      ledger: changed ? state : null,
      originalLedger: ledger.raw,
    },
  };
}

export interface StagedImportOriginals {
  stagedImports: string[];
  writtenLedger: string;
  undo: () => Promise<boolean>;
}

export class SourceRestoreError extends Error {
  declare readonly cause: unknown;

  constructor(
    cause: unknown,
    readonly undone: boolean,
    readonly reason?: string,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.cause = cause;
    this.name = 'SourceRestoreError';
  }
}

export async function stageImportOriginalsAgain(
  scopeDir: string,
  plan: ImportRestorePlan,
  restageImport: RestageImportCallback,
): Promise<StagedImportOriginals> {
  const ledger = await inspectImportState(scopeDir);
  if (ledger.kind !== 'present' || ledger.raw !== plan.originalLedger) {
    throw new Error('The import ledger changed before imports were staged.');
  }
  const stagedImports: string[] = [];
  const removeStaged = new Map<string, () => Promise<void>>();
  let writtenLedger: string | undefined;
  const undo = async (): Promise<boolean> => {
    const failures: unknown[] = [];
    if (writtenLedger !== undefined) {
      await replaceImportState(scopeDir, writtenLedger, ledger.raw).catch(
        (error: unknown) => failures.push(error),
      );
    }
    try {
      const current = await inspectImportState(scopeDir);
      if (current.kind === 'invalid') {
        throw new Error('Cannot check the current import ledger.');
      }
      if (current.kind === 'present' && current.raw !== ledger.raw) {
        for (const entry of Object.values(current.state.sources)) {
          if (
            isLiveImportEntry(entry) &&
            entry.consolidatedAt === undefined &&
            removeStaged.delete(entry.stagedAs)
          ) {
            failures.push(new Error('A staged import is now in use.'));
          }
        }
      }
      for (const remove of removeStaged.values()) {
        await remove().catch((error: unknown) => failures.push(error));
      }
    } catch (error) {
      failures.push(error);
    }
    for (const failure of failures) {
      process.emitWarning(
        failure instanceof Error ? failure.message : String(failure),
        { code: 'LOCAL_MEMORY_REBUILD_UNDO_FAILED' },
      );
    }
    return failures.length === 0;
  };
  const state: ImportState = {
    version: 1,
    sources: { ...ledger.state.sources },
  };
  try {
    for (const { sourcePath } of plan.restages) {
      const current = state.sources[sourcePath];
      if (current === undefined || !('stagedAs' in current)) {
        throw new Error(
          'The import ledger changed before imports were staged.',
        );
      }
      const { entry, stagedContent } = await restageImport({
        sourcePath,
        previous: current,
      });
      if (stagedContent !== undefined) {
        removeStaged.set(
          entry.stagedAs,
          undoNewMemoryFile(
            scopeDir,
            join(scopeDir, entry.stagedAs),
            stagedContent,
          ),
        );
      }
      stagedImports.push(entry.stagedAs);
      state.sources[sourcePath] = entry;
    }
    writtenLedger = await replaceImportState(scopeDir, ledger.raw, state);
  } catch (error) {
    throw new SourceRestoreError(
      error,
      await undo(),
      error instanceof RestageImportRefusedError
        ? error.kind === 'moved'
          ? REBUILD_IMPORT_MOVED_REASON
          : REBUILD_IMPORT_ORIGIN_UNKNOWN_REASON
        : undefined,
    );
  }
  return { stagedImports, writtenLedger, undo };
}

export interface RestoredSourcesHandle extends RestoredConsolidatedSources {
  restoredImports: string[];
  expectedLedger: string | null;
  duplicateInboxNotes: Set<string>;
  undo: () => Promise<boolean>;
}

export async function restoreConsolidatedSources(
  scopeDir: string,
  plan: ImportRestorePlan,
): Promise<RestoredSourcesHandle> {
  const moves: SourceMove[] = [];
  let writtenLedger: string | undefined;
  const undo = async (): Promise<boolean> => {
    const failures: unknown[] = [];
    for (const move of [...moves].reverse()) {
      await moveBack(scopeDir, move).catch((error: unknown) =>
        failures.push(error),
      );
    }
    moves.length = 0;
    if (writtenLedger !== undefined && plan.originalLedger !== null) {
      await replaceImportState(
        scopeDir,
        writtenLedger,
        plan.originalLedger,
      ).catch((error: unknown) => failures.push(error));
    }
    for (const failure of failures) {
      process.emitWarning(
        failure instanceof Error ? failure.message : String(failure),
        { code: 'LOCAL_MEMORY_REBUILD_UNDO_FAILED' },
      );
    }
    return failures.length === 0;
  };
  try {
    const duplicateInboxNotes = await restoreArchivedInboxNotes(
      scopeDir,
      moves,
    );
    const inboxNotes = moves.length;
    const archiveDir = join(scopeDir, 'imported', ARCHIVE_DIRNAME);
    for (const restore of plan.restores) {
      await ensureOwnerOnlyMemoryDir(scopeDir, join(scopeDir, 'imported'));
      const from = join(archiveDir, restore.archived);
      const to = join(scopeDir, restore.stagedAs);
      await moveWithoutReplacing(scopeDir, from, to);
      moves.push({ from, to });
    }
    if (plan.ledger !== null && plan.originalLedger !== null) {
      writtenLedger = await replaceImportState(
        scopeDir,
        plan.originalLedger,
        plan.ledger,
      );
    }
    return {
      inboxNotes,
      imports: plan.restores.length,
      expectedLedger: writtenLedger ?? plan.originalLedger,
      restoredImports: plan.restores.map((restore) => restore.stagedAs),
      duplicateInboxNotes,
      undo,
    };
  } catch (error) {
    throw new SourceRestoreError(error, await undo());
  }
}

export async function consolidatedSourcesFullyRestored(
  scopeDir: string,
  restored: RestoredSourcesHandle,
): Promise<boolean> {
  const archivedNotes = (
    await listMarkdownFiles(scopeDir, join(scopeDir, 'inbox', ARCHIVE_DIRNAME))
  ).filter((name) => !name.startsWith(PRUNED_TOPIC_ARCHIVE_PREFIX));
  if (archivedNotes.some((name) => !restored.duplicateInboxNotes.has(name))) {
    return false;
  }
  const plan = await planConsolidatedSourceRestore(scopeDir);
  return (
    plan.ok &&
    plan.imports.originalLedger === restored.expectedLedger &&
    plan.imports.restores.length === 0 &&
    plan.imports.restages.length === 0 &&
    plan.imports.ledger === null
  );
}

interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

async function fileIdentity(
  scopeDir: string,
  filePath: string,
): Promise<FileIdentity | null> {
  await assertMemoryAccessContained(scopeDir, filePath);
  try {
    const info = await stat(filePath, { bigint: true });
    return info.isFile() ? { dev: info.dev, ino: info.ino } : null;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw error;
  }
}

async function archiveIdentities(
  scopeDir: string,
  directory: string,
): Promise<FileIdentity[]> {
  const identities: FileIdentity[] = [];
  for (const name of await listMarkdownFiles(scopeDir, directory)) {
    const identity = await fileIdentity(scopeDir, join(directory, name));
    if (identity !== null) identities.push(identity);
  }
  return identities;
}

async function readLedgerOrNull(scopeDir: string): Promise<ImportState | null> {
  try {
    const ledger = await inspectImportState(scopeDir);
    return ledger.kind === 'present' ? ledger.state : null;
  } catch {
    return null;
  }
}

function consolidationStamp(
  ledger: ImportState | null,
  stagedAs: string,
): string | undefined {
  for (const entry of Object.values(ledger?.sources ?? {})) {
    if ('stagedAs' in entry && entry.stagedAs === stagedAs) {
      return entry.consolidatedAt;
    }
  }
  return undefined;
}

interface TrackedSource {
  identity: FileIdentity | null;
  initialStamp: string | undefined;
}

export interface RebuildPendingCount {
  total: number;
  unusableRebuildImports: number;
}

export interface DrainPendingStop {
  stop: string;
}

export interface RebuildSourceTracker {
  count: () => Promise<RebuildPendingCount | DrainPendingStop>;
  recordRun: (result: ConsolidationTaskResult) => void;
}

export async function trackRebuildSources(
  scopeDir: string,
  rebuildImports: readonly string[],
): Promise<RebuildSourceTracker> {
  const rebuilding = new Set(rebuildImports);
  const ledgerAtStart = await readLedgerOrNull(scopeDir);
  const tracked = new Map<string, TrackedSource>();
  for (const name of await listPendingInboxNotes(scopeDir)) {
    tracked.set(`inbox/${name}`, {
      identity: await fileIdentity(scopeDir, join(scopeDir, 'inbox', name)),
      initialStamp: undefined,
    });
  }
  for (const fileKey of Array.from(rebuilding)) {
    tracked.set(fileKey, {
      identity: await fileIdentity(scopeDir, join(scopeDir, fileKey)),
      initialStamp: consolidationStamp(ledgerAtStart, fileKey),
    });
  }
  let successfulRuns = 0;

  const count = async (): Promise<RebuildPendingCount | DrainPendingStop> => {
    const pending = await listPendingSources(scopeDir);
    const present = new Set([
      ...pending.inboxFiles.map((name) => `inbox/${name}`),
      ...pending.imports.map((source) => source.fileKey),
      ...pending.unusableImports.map((name) => `imported/${name}`),
    ]);
    let ledger: ImportState | null | undefined;
    const archives = new Map<string, FileIdentity[]>();
    const archived = async (fileKey: string): Promise<FileIdentity[]> => {
      const folder = fileKey.startsWith('imported/') ? 'imported' : 'inbox';
      const known = archives.get(folder);
      if (known !== undefined) return known;
      const identities = await archiveIdentities(
        scopeDir,
        join(scopeDir, folder, ARCHIVE_DIRNAME),
      );
      archives.set(folder, identities);
      return identities;
    };
    const consumed = async (
      fileKey: string,
      source: TrackedSource,
    ): Promise<boolean> => {
      if (fileKey.startsWith('imported/')) {
        ledger ??= await readLedgerOrNull(scopeDir);
        const stamp = consolidationStamp(ledger, fileKey);
        if (stamp !== undefined && stamp !== source.initialStamp) return true;
      }
      const identity = source.identity;
      if (successfulRuns === 0 || identity === null) return false;
      return (await archived(fileKey)).some(
        (candidate) =>
          candidate.dev === identity.dev && candidate.ino === identity.ino,
      );
    };

    let unresolved = 0;
    for (const [fileKey, source] of Array.from(tracked)) {
      if (present.has(fileKey)) {
        const identity = await fileIdentity(scopeDir, join(scopeDir, fileKey));
        if (identity !== null) {
          source.identity = identity;
          continue;
        }
      }
      if (await consumed(fileKey, source)) tracked.delete(fileKey);
      else unresolved += 1;
    }
    if (unresolved > 0) return { stop: REBUILD_SOURCES_MISSING_REASON };

    const unusableRebuildImports = pending.unusableImports.filter((name) =>
      rebuilding.has(`imported/${name}`),
    ).length;
    return {
      total:
        pending.inboxFiles.length +
        pending.imports.length +
        unusableRebuildImports,
      unusableRebuildImports,
    };
  };

  return {
    count,
    recordRun: (result: ConsolidationTaskResult): void => {
      if (result.status === 'success') successfulRuns += 1;
    },
  };
}

export function consolidatedMemoryClearedState(
  prior: LocalMemoryState,
): LocalMemoryState {
  const topicFiles = prior.topicFiles.filter((topic) =>
    isChatHistoryProfileTopic(topic.filename),
  );
  const profileLine =
    topicFiles.length > 0
      ? findChatHistoryProfileIndexLine(prior.memoryMd ?? '')
      : undefined;
  return {
    memoryMd: profileLine === undefined ? null : `${profileLine}\n`,
    topicFiles,
  };
}

export async function clearConsolidatedMemory(
  scopeDir: string,
  guard: LocalMemoryWriteGuard,
): Promise<void> {
  const indexPath = join(scopeDir, 'MEMORY.md');
  const memoryMd = (await readMemoryText(indexPath, scopeDir)) ?? '';
  const topics = await listTopicFilenames(scopeDir);
  const profileKept = topics.some(isChatHistoryProfileTopic);
  const profileLine = profileKept
    ? findChatHistoryProfileIndexLine(memoryMd)
    : undefined;
  const index =
    profileLine === undefined
      ? null
      : await guard.stage(indexPath, `${profileLine}\n`);
  for (const filename of topics) {
    if (isChatHistoryProfileTopic(filename)) continue;
    await guard.remove(join(scopeDir, 'topics', filename));
  }
  if (index === null) await guard.remove(indexPath);
  else await guard.replace(index);
}

export interface DrainConsolidationOptions {
  runOnce: () => Promise<ConsolidationTaskResult>;
  countPending: () => Promise<number | DrainPendingStop>;
  mayContinue?: () => Promise<boolean>;
  stopReason?: string;
  onRun?: (result: ConsolidationTaskResult) => Promise<void>;
  maxRuns?: number;
}

export interface DrainConsolidationOutcome {
  status: 'completed' | 'stopped';
  reason?: string;
  runs: number;
}

export async function drainConsolidation(
  options: DrainConsolidationOptions,
): Promise<DrainConsolidationOutcome> {
  const maxRuns = options.maxRuns ?? MAX_REBUILD_CONSOLIDATION_RUNS;
  const initial = await options.countPending();
  if (typeof initial !== 'number') {
    return { status: 'stopped', reason: initial.stop, runs: 0 };
  }
  let pending = initial;
  let runs = 0;
  while (runs < maxRuns) {
    if (options.mayContinue && !(await options.mayContinue())) {
      return {
        status: 'stopped',
        reason: options.stopReason ?? 'cancelled',
        runs,
      };
    }
    let result: ConsolidationTaskResult;
    try {
      result = await options.runOnce();
    } catch (error) {
      if (error instanceof LocalMemoryWriteAdmissionError) throw error;
      result = {
        status: 'failed',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    runs += 1;
    await options.onRun?.(result);
    if (result.status !== 'success' && result.status !== 'clean') {
      return {
        status: 'stopped',
        reason: result.reason ?? result.status,
        runs,
      };
    }
    const remaining = await options.countPending();
    if (typeof remaining !== 'number') {
      return { status: 'stopped', reason: remaining.stop, runs };
    }
    if (remaining === 0) return { status: 'completed', runs };
    if (result.status === 'clean') {
      return { status: 'stopped', reason: 'undrainable', runs };
    }
    if (remaining >= pending) {
      return { status: 'stopped', reason: 'no-progress', runs };
    }
    pending = remaining;
  }
  return { status: 'stopped', reason: 'too-many-runs', runs };
}
