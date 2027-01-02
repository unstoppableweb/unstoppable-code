import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  findChatHistoryProfileIndexLine,
  isChatHistoryProfileTopic,
  removeChatHistoryProfileIndexLines,
  replaceChatHistoryProfileIndexLine,
} from '@canopy/memory-consolidation/chat-history-profile';
import { topicIdentity } from '@canopy/memory-consolidation/topic-identity';
import { recordMemoryEdit, withMemoryWriteLock } from './edit-coordination';
import {
  assertMemoryAccessContained,
  assertMemoryPathContained,
  assertMemoryScopeLockHeld,
  assertMemoryWriteAdmitted,
  ensureOwnerOnlyMemoryDir,
  isMemoryAccessContained,
  LocalMemoryWriteAdmissionError,
  readMemoryText,
  runWithMemoryWriteAdmission,
} from './memory-files';
import {
  SNAPSHOT_MANIFEST,
  SNAPSHOT_VERSION,
  isNodeError,
  isSnapshotTopicFilename,
  listTopicFilenames,
  readLocalMemorySnapshot,
  readableSnapshotSummary,
  snapshotIds,
  snapshotsDir,
  type LocalMemorySnapshotReason,
  type LocalMemorySnapshotSummary,
  type LocalMemoryState,
  type SnapshotManifest,
} from './memory-snapshots';

export const LOCAL_MEMORY_SNAPSHOT_RETENTION = 10;
const PINNED_SNAPSHOT_REASONS: readonly LocalMemorySnapshotReason[] = [
  'rebuild',
  'restore',
];

async function pruneSnapshots(
  scopeDir: string,
  justMade: string,
): Promise<void> {
  const directory = snapshotsDir(scopeDir);
  await assertMemoryAccessContained(scopeDir, directory);
  const entries = await readdir(directory, { withFileTypes: true });
  const staleStaging = entries
    .filter(
      (entry) => entry.name.startsWith('.') && entry.name.endsWith('.tmp'),
    )
    .map((entry) => entry.name);
  const pinned = new Set<LocalMemorySnapshotReason>();
  let kept = 0;
  const expired: string[] = [];
  for (const id of await snapshotIds(scopeDir)) {
    const summary = await readableSnapshotSummary(scopeDir, id);
    if (summary === null) continue;
    const pinnable =
      PINNED_SNAPSHOT_REASONS.includes(summary.reason) &&
      !pinned.has(summary.reason);
    if (pinnable) pinned.add(summary.reason);
    if (kept < LOCAL_MEMORY_SNAPSHOT_RETENTION) kept += 1;
    else if (!pinnable && id !== justMade) expired.push(id);
  }
  for (const name of [...staleStaging, ...expired]) {
    await assertMemoryScopeLockHeld();
    const path = join(directory, name);
    if (await isMemoryAccessContained(scopeDir, path)) {
      await assertMemoryWriteAdmitted();
      await rm(path, { recursive: true, force: true });
    }
  }
}

function snapshotId(now: Date): string {
  return `${now.toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
}

export async function readLocalMemoryState(
  scopeDir: string,
): Promise<LocalMemoryState> {
  const memoryMd = await readMemoryText(join(scopeDir, 'MEMORY.md'), scopeDir);
  const topicFiles: Array<{ filename: string; content: string }> = [];
  for (const filename of await listTopicFilenames(scopeDir)) {
    const content = await readMemoryText(
      join(scopeDir, 'topics', filename),
      scopeDir,
    );
    if (content !== null) topicFiles.push({ filename, content });
  }
  return { memoryMd, topicFiles };
}

async function saveSnapshot(
  scopeDir: string,
  state: LocalMemoryState,
  reason: LocalMemorySnapshotReason,
  now: Date,
): Promise<LocalMemorySnapshotSummary | null> {
  const { memoryMd, topicFiles } = state;
  if (memoryMd === null && topicFiles.length === 0) return null;

  const id = snapshotId(now);
  const directory = snapshotsDir(scopeDir);
  await ensureOwnerOnlyMemoryDir(scopeDir, directory);
  const staging = join(directory, `.${id}.tmp`);
  const manifest: SnapshotManifest = {
    version: SNAPSHOT_VERSION,
    createdAt: now.toISOString(),
    reason,
    hasIndex: memoryMd !== null,
    topics: topicFiles.map((topic) => topic.filename),
  };
  try {
    await assertMemoryAccessContained(scopeDir, join(staging, 'topics'));
    await assertMemoryWriteAdmitted();
    await mkdir(join(staging, 'topics'), { recursive: true, mode: 0o700 });
    const write = async (path: string, content: string): Promise<void> => {
      await assertMemoryAccessContained(scopeDir, path);
      await assertMemoryWriteAdmitted();
      await writeFile(path, content, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
    };
    if (memoryMd !== null) await write(join(staging, 'MEMORY.md'), memoryMd);
    for (const topic of topicFiles) {
      await write(join(staging, 'topics', topic.filename), topic.content);
    }
    await write(
      join(staging, SNAPSHOT_MANIFEST),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await assertMemoryScopeLockHeld();
    await assertMemoryAccessContained(scopeDir, staging);
    await assertMemoryAccessContained(scopeDir, join(directory, id));
    await assertMemoryWriteAdmitted();
    await rename(staging, join(directory, id));
  } catch (error) {
    try {
      await assertMemoryAccessContained(scopeDir, staging);
      await assertMemoryWriteAdmitted();
      await rm(staging, { recursive: true, force: true }).catch(
        () => undefined,
      );
    } catch {}
    throw error;
  }
  await pruneSnapshots(scopeDir, id);
  return {
    id,
    createdAt: manifest.createdAt,
    reason,
    topicCount: topicFiles.length,
  };
}

export async function saveLocalMemorySnapshot(
  scopeDir: string,
  state: LocalMemoryState,
  reason: LocalMemorySnapshotReason,
  now: Date = new Date(),
): Promise<LocalMemorySnapshotSummary | null> {
  return saveSnapshot(scopeDir, state, reason, now);
}

export async function createLocalMemorySnapshot(
  scopeDir: string,
  reason: LocalMemorySnapshotReason,
  now: Date = new Date(),
): Promise<LocalMemorySnapshotSummary | null> {
  return saveSnapshot(
    scopeDir,
    await readLocalMemoryState(scopeDir),
    reason,
    now,
  );
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if (!isNodeError(error, 'ENOENT')) throw error;
  }
}

function restoredIndex(
  snapshotMemoryMd: string | null,
  keptProfile: { line: string | undefined } | null,
): string | null {
  if (keptProfile === null) return snapshotMemoryMd;
  if (keptProfile.line === undefined) {
    return snapshotMemoryMd === null
      ? null
      : removeChatHistoryProfileIndexLines(snapshotMemoryMd);
  }
  return replaceChatHistoryProfileIndexLine(
    snapshotMemoryMd ?? '',
    keptProfile.line,
  );
}

async function sameFile(
  scopeDir: string,
  left: string,
  right: string,
): Promise<boolean> {
  await assertMemoryAccessContained(scopeDir, left);
  await assertMemoryAccessContained(scopeDir, right);
  try {
    const [a, b] = await Promise.all([
      stat(left, { bigint: true }),
      stat(right, { bigint: true }),
    ]);
    return a.dev === b.dev && a.ino === b.ino;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return false;
    return true;
  }
}

async function topicsOutsideSnapshot(
  scopeDir: string,
  restoredFilenames: readonly string[],
  keepCurrentProfile: boolean,
): Promise<string[]> {
  const topicsDir = join(scopeDir, 'topics');
  const outside: string[] = [];
  const restored = new Set(restoredFilenames);
  const restoredByIdentity = new Map<string, string[]>();
  for (const filename of restoredFilenames) {
    const identity = topicIdentity(filename);
    restoredByIdentity.set(identity, [
      ...(restoredByIdentity.get(identity) ?? []),
      filename,
    ]);
  }
  for (const filename of await listTopicFilenames(scopeDir)) {
    if (restored.has(filename)) continue;
    if (keepCurrentProfile && isChatHistoryProfileTopic(filename)) continue;
    const variants = restoredByIdentity.get(topicIdentity(filename)) ?? [];
    let isRestoredFile = false;
    for (const variant of variants) {
      const path = join(topicsDir, variant);
      isRestoredFile ||= await sameFile(
        scopeDir,
        join(topicsDir, filename),
        path,
      );
    }
    if (!isRestoredFile) outside.push(join(topicsDir, filename));
  }
  return outside;
}

export class LocalMemoryScopeChangedError extends Error {
  constructor(readonly changedMemory = false) {
    super(
      changedMemory
        ? 'Memories changed while this was running, so it stopped part way.'
        : 'Memories changed while this was running, so nothing was changed.',
    );
    this.name = 'LocalMemoryScopeChangedError';
  }
}

interface StateFiles {
  memoryMd: string | null;
  topics: Map<string, string>;
  byIdentity: Map<string, string>;
  ambiguous: Set<string>;
}

function stateFiles(state: LocalMemoryState): StateFiles {
  const topics = new Map<string, string>();
  const byIdentity = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const topic of state.topicFiles) {
    topics.set(topic.filename, topic.content);
    const identity = topicIdentity(topic.filename);
    if (byIdentity.has(identity)) ambiguous.add(identity);
    byIdentity.set(identity, topic.content);
  }
  return { memoryMd: state.memoryMd, topics, byIdentity, ambiguous };
}

function topicContent(files: StateFiles, filename: string): string | null {
  const exact = files.topics.get(filename);
  if (exact !== undefined) return exact;
  const identity = topicIdentity(filename);
  if (files.ambiguous.has(identity)) return null;
  return files.byIdentity.get(identity) ?? null;
}

function stateMatches(
  actual: LocalMemoryState,
  expected: readonly LocalMemoryState[],
): boolean {
  if (!expected.some((state) => state.memoryMd === actual.memoryMd)) {
    return false;
  }
  const actualFiles = stateFiles(actual);
  const expectedFiles = expected.map(stateFiles);
  const names = new Set([
    ...actual.topicFiles.map((topic) => topic.filename),
    ...expected.flatMap((state) =>
      state.topicFiles.map((topic) => topic.filename),
    ),
  ]);
  for (const name of Array.from(names)) {
    const content = topicContent(actualFiles, name);
    if (!expectedFiles.some((files) => topicContent(files, name) === content)) {
      return false;
    }
  }
  return true;
}

export interface StagedLocalMemoryFile {
  readonly targetPath: string;
  readonly temporaryPath: string;
  readonly content: string;
}

export interface LocalMemoryWriteGuard {
  stage(targetPath: string, content: string): Promise<StagedLocalMemoryFile>;
  replace(staged: StagedLocalMemoryFile): Promise<string | null>;
  remove(targetPath: string): Promise<void>;
  move(from: string, to: string): Promise<void>;
}

type MemoryFileKey =
  | { kind: 'index' }
  | { kind: 'topic'; filename: string; identity: string };

function createLocalMemoryWriteGuard(
  scopeDir: string,
  expected: readonly LocalMemoryState[],
): {
  guard: LocalMemoryWriteGuard;
  discardStaged: () => Promise<void>;
} {
  const indexPath = join(scopeDir, 'MEMORY.md');
  const topicsDir = join(scopeDir, 'topics');
  const expectedFiles = expected.map(stateFiles);
  const staged = new Set<string>();
  const ownIndex: Array<string | null> = [];
  const ownTopics = new Map<string, Array<string | null>>();
  let verifiedScope = false;
  let changedMemory = false;
  let stopped = false;

  const keyFor = (path: string): MemoryFileKey | null => {
    if (path === indexPath) return { kind: 'index' };
    const filename = basename(path);
    return join(topicsDir, filename) === path &&
      isSnapshotTopicFilename(filename)
      ? { kind: 'topic', filename, identity: topicIdentity(filename) }
      : null;
  };
  const stop = (): never => {
    stopped = true;
    throw new LocalMemoryScopeChangedError(changedMemory);
  };
  const allowed = (key: MemoryFileKey, content: string): boolean => {
    if (key.kind === 'index') {
      return (
        expectedFiles.some((files) => files.memoryMd === content) ||
        ownIndex.includes(content)
      );
    }
    return (
      expectedFiles.some(
        (files) => topicContent(files, key.filename) === content,
      ) || (ownTopics.get(key.identity) ?? []).includes(content)
    );
  };
  const recordOwn = (key: MemoryFileKey, content: string | null): void => {
    if (key.kind === 'index') {
      ownIndex.push(content);
      return;
    }
    ownTopics.set(key.identity, [
      ...(ownTopics.get(key.identity) ?? []),
      content,
    ]);
  };
  const verify = async (path: string): Promise<string | null> => {
    if (stopped) stop();
    await assertMemoryPathContained(scopeDir, dirname(path));
    await assertMemoryAccessContained(scopeDir, path);
    await assertMemoryScopeLockHeld();
    const key = keyFor(path);
    if (key === null) return null;
    if (!verifiedScope) {
      let live: LocalMemoryState;
      try {
        live = await readLocalMemoryState(scopeDir);
      } catch {
        return stop();
      }
      if (!stateMatches(live, expected)) stop();
      verifiedScope = true;
    }
    let live: string | null;
    try {
      live = await readMemoryText(path, scopeDir);
    } catch (error) {
      stopped = true;
      throw error;
    }
    if (live !== null && !allowed(key, live)) stop();
    return live;
  };

  const guard: LocalMemoryWriteGuard = {
    async stage(targetPath, content) {
      if (stopped) stop();
      await assertMemoryAccessContained(scopeDir, targetPath);
      await ensureOwnerOnlyMemoryDir(scopeDir, dirname(targetPath));
      const temporaryPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
      staged.add(temporaryPath);
      await assertMemoryAccessContained(scopeDir, temporaryPath);
      await assertMemoryWriteAdmitted();
      await writeFile(temporaryPath, content, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      return { targetPath, temporaryPath, content };
    },
    async replace(file) {
      const previous = await verify(file.targetPath);
      await assertMemoryAccessContained(scopeDir, file.temporaryPath);
      await assertMemoryAccessContained(scopeDir, file.targetPath);
      await assertMemoryWriteAdmitted();
      await rename(file.temporaryPath, file.targetPath);
      staged.delete(file.temporaryPath);
      changedMemory = true;
      const key = keyFor(file.targetPath);
      if (key !== null) recordOwn(key, file.content);
      return previous;
    },
    async remove(targetPath) {
      await verify(targetPath);
      await assertMemoryAccessContained(scopeDir, targetPath);
      await assertMemoryWriteAdmitted();
      await unlinkIfPresent(targetPath);
      changedMemory = true;
      const key = keyFor(targetPath);
      if (key !== null) recordOwn(key, null);
    },
    async move(from, to) {
      await verify(from);
      await verify(to);
      await assertMemoryAccessContained(scopeDir, from);
      await assertMemoryAccessContained(scopeDir, to);
      await assertMemoryWriteAdmitted();
      await rename(from, to);
      changedMemory = true;
    },
  };
  return {
    guard,
    discardStaged: async (): Promise<void> => {
      await Promise.all(
        Array.from(staged, async (path) => {
          await assertMemoryAccessContained(scopeDir, path);
          await unlink(path);
        }).map((cleanup) => {
          return cleanup.catch(() => undefined);
        }),
      );
      staged.clear();
    },
  };
}

export async function runVerifiedLocalMemoryWrite<T>(
  scopeDir: string,
  expected: readonly LocalMemoryState[],
  write: (guard: LocalMemoryWriteGuard) => Promise<T>,
): Promise<T> {
  let live: LocalMemoryState;
  try {
    live = await readLocalMemoryState(scopeDir);
  } catch {
    throw new LocalMemoryScopeChangedError();
  }
  if (!stateMatches(live, expected)) throw new LocalMemoryScopeChangedError();
  const { guard, discardStaged } = createLocalMemoryWriteGuard(
    scopeDir,
    expected,
  );
  try {
    return await write(guard);
  } finally {
    await discardStaged();
  }
}

function planSnapshotRestore(
  prior: LocalMemoryState,
  snapshot: LocalMemoryState,
): {
  keepCurrentProfile: boolean;
  restoredTopics: LocalMemoryState['topicFiles'];
  target: LocalMemoryState;
} {
  const keptProfile = prior.topicFiles.filter((topic) =>
    isChatHistoryProfileTopic(topic.filename),
  );
  const keepCurrentProfile = keptProfile.length > 0;
  const restoredTopics = snapshot.topicFiles.filter(
    (topic) =>
      !(keepCurrentProfile && isChatHistoryProfileTopic(topic.filename)),
  );
  const memoryMd = restoredIndex(
    snapshot.memoryMd,
    keepCurrentProfile
      ? { line: findChatHistoryProfileIndexLine(prior.memoryMd ?? '') }
      : null,
  );
  return {
    keepCurrentProfile,
    restoredTopics,
    target: { memoryMd, topicFiles: [...restoredTopics, ...keptProfile] },
  };
}

async function applySnapshotContent(
  scopeDir: string,
  plan: ReturnType<typeof planSnapshotRestore>,
  guard: LocalMemoryWriteGuard,
): Promise<void> {
  const topics: StagedLocalMemoryFile[] = [];
  for (const topic of plan.restoredTopics) {
    topics.push(
      await guard.stage(
        join(scopeDir, 'topics', topic.filename),
        topic.content,
      ),
    );
  }
  const indexPath = join(scopeDir, 'MEMORY.md');
  const index =
    plan.target.memoryMd === null
      ? null
      : await guard.stage(indexPath, plan.target.memoryMd);
  const outside = await topicsOutsideSnapshot(
    scopeDir,
    plan.restoredTopics.map((topic) => topic.filename),
    plan.keepCurrentProfile,
  );
  for (const topic of topics) await guard.replace(topic);
  if (index === null) await guard.remove(indexPath);
  else await guard.replace(index);
  for (const path of outside) await guard.remove(path);
}

export async function localMemoryScopeHoldsState(
  scopeDir: string,
  state: LocalMemoryState,
): Promise<boolean> {
  try {
    return stateMatches(await readLocalMemoryState(scopeDir), [state]);
  } catch {
    return false;
  }
}

export async function localMemorySnapshotHoldsState(
  scopeDir: string,
  id: string,
  state: LocalMemoryState,
): Promise<boolean> {
  try {
    return stateMatches(await readLocalMemorySnapshot(scopeDir, id), [state]);
  } catch {
    return false;
  }
}

export async function writeLocalMemoryStateExactly(
  scopeDir: string,
  state: LocalMemoryState,
  guard: LocalMemoryWriteGuard,
): Promise<void> {
  const saved = new Set(state.topicFiles.map((topic) => topic.filename));
  const extra = (await listTopicFilenames(scopeDir)).filter(
    (filename) => !saved.has(filename),
  );
  const topics: StagedLocalMemoryFile[] = [];
  for (const topic of state.topicFiles) {
    topics.push(
      await guard.stage(
        join(scopeDir, 'topics', topic.filename),
        topic.content,
      ),
    );
  }
  const indexPath = join(scopeDir, 'MEMORY.md');
  const index =
    state.memoryMd === null
      ? null
      : await guard.stage(indexPath, state.memoryMd);
  for (const filename of extra) {
    await guard.remove(join(scopeDir, 'topics', filename));
  }
  for (const topic of topics) await guard.replace(topic);
  if (index === null) await guard.remove(indexPath);
  else await guard.replace(index);
}

const LOCAL_MEMORY_RESTORE_MESSAGES = {
  'snapshot-unverified':
    "Couldn't save a snapshot of current memories, so nothing was changed.",
  'scope-changed':
    'Memories changed before the snapshot could be restored, so nothing was changed.',
  'rollback-scope-changed':
    "Couldn't finish restoring the snapshot, and memories changed meanwhile, so they were left as they are.",
} as const;

export type LocalMemoryRestoreErrorCode =
  keyof typeof LOCAL_MEMORY_RESTORE_MESSAGES;

export class LocalMemoryRestoreError extends Error {
  constructor(readonly code: LocalMemoryRestoreErrorCode) {
    super(LOCAL_MEMORY_RESTORE_MESSAGES[code]);
    this.name = 'LocalMemoryRestoreError';
  }
}

function emitRestoreRollbackWarning(error: unknown): void {
  process.emitWarning(error instanceof Error ? error.message : String(error), {
    code: 'LOCAL_MEMORY_RESTORE_ROLLBACK_FAILED',
  });
}

export async function restoreLocalMemorySnapshot(
  scopeDir: string,
  id: string,
  assertTarget: () => void = () => undefined,
  precondition?: () => Promise<void>,
): Promise<{ previousSnapshotId: string | null }> {
  return withMemoryWriteLock(scopeDir, async () => {
    assertTarget();
    await precondition?.();
    await recordMemoryEdit(scopeDir);
    const snapshot = await readLocalMemorySnapshot(scopeDir, id);
    const prior = await readLocalMemoryState(scopeDir);
    const previous = await saveSnapshot(scopeDir, prior, 'restore', new Date());
    if (
      previous !== null &&
      !(await localMemorySnapshotHoldsState(scopeDir, previous.id, prior))
    ) {
      throw new LocalMemoryRestoreError('snapshot-unverified');
    }
    const plan = planSnapshotRestore(prior, snapshot);
    assertTarget();
    try {
      await runVerifiedLocalMemoryWrite(scopeDir, [prior], (guard) =>
        applySnapshotContent(scopeDir, plan, guard),
      );
    } catch (error) {
      if (
        error instanceof LocalMemoryScopeChangedError &&
        !error.changedMemory
      ) {
        throw new LocalMemoryRestoreError('scope-changed');
      }
      if (
        error instanceof LocalMemoryWriteAdmissionError &&
        (await localMemoryScopeHoldsState(scopeDir, prior))
      ) {
        throw error;
      }
      try {
        await runVerifiedLocalMemoryWrite(
          scopeDir,
          [prior, plan.target],
          (guard) =>
            runWithMemoryWriteAdmission(undefined, () =>
              writeLocalMemoryStateExactly(scopeDir, prior, guard),
            ),
        );
      } catch (rollbackError) {
        emitRestoreRollbackWarning(rollbackError);
        if (rollbackError instanceof LocalMemoryScopeChangedError) {
          throw new LocalMemoryRestoreError('rollback-scope-changed');
        }
      }
      if (error instanceof LocalMemoryScopeChangedError) {
        throw new LocalMemoryRestoreError('scope-changed');
      }
      throw error;
    }
    return { previousSnapshotId: previous?.id ?? null };
  });
}
