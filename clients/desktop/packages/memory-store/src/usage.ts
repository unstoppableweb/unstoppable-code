// Advisory usage counters for local memory files, persisted as a versioned
// JSON file (`usage.json`) per memory scope directory.
//
// All I/O is asynchronous (`node:fs/promises`) so no memory tool call or
// consolidation run performs blocking work on the Electron main event loop.
// Writes are serialized through an in-memory promise chain per scope
// directory so concurrent updates cannot lose counter bumps.
//
// Usage is advisory; content remains intact when counters fail. To keep that
// contract safe for retention decisions, the store persists `trackingSince`:
// the moment continuous usage tracking started for the scope. It is set when
// the file is first created and reset whenever a corrupt or incompatible
// file is recreated. Readers receive `trackingSince: null` when the store is
// absent, unreadable, contains any invalid row, or belongs to a scope whose
// last mutation failed to persist, which callers must treat as "usage
// unknown — never prune", not as zero usage.
//
// Failed mutations fail closed: a lost counter bump would otherwise leave an
// old zero-count row plus an intact tracking window on disk, which reads as
// affirmative evidence of non-use for a file that was actually used. A
// mutation failure therefore flags the scope in-memory (readers report
// tracking unavailable), best-effort deletes the persisted store so the
// fail-closed state survives a process restart, and the next successful
// write recreates the store with a fresh tracking window.
import { lstat, mkdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { renameWithRetry } from '@canopy/execution-engine/node/lib/atomic-file';
import { isRecord } from '@canopy/execution-engine/node/lib/type-guards';
import {
  ensureOwnerOnlyDir,
  isBotMemoryScopeDir,
  isNodeError,
  MemoryPathNotContainedError,
  readMemoryText,
  assertMemoryAccessContained,
} from './memory-files';
import { memoryFileIdentity } from '@canopy/memory-consolidation/topic-identity';

export type MemoryUsageReplicaHook = (
  scopeDir: string,
  counts: ReadonlyMap<string, number>,
  usedAt: string,
) => void;

let usageReplicaHookProvider: (() => MemoryUsageReplicaHook | null) | null =
  null;

/**
 * Installs a host-supplied hook notified when non-Bot usage is recorded.
 * Electron main binds this to its memory sync replica hooks (M3); the daemon
 * leaves it unset for device-local scopes.
 */
export function setMemoryUsageReplicaHookProvider(
  provider: (() => MemoryUsageReplicaHook | null) | null,
): void {
  usageReplicaHookProvider = provider;
}

export interface MemoryUsageEntry {
  usageCount: number;
  citationCount?: number;
  usageSignalCount?: number;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface MemoryUsageSnapshot {
  trackingSince: string | null;
  entries: Map<string, MemoryUsageEntry>;
}

interface UsageFile {
  version: 1;
  trackingSince: string;
  entries: Record<string, MemoryUsageEntry>;
}

const USAGE_FILE_VERSION = 1;
const USAGE_FILENAME = 'usage.json';
const MAX_FILE_KEY_LENGTH = 1_000;

function isValidTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isMemoryUsageEntry(value: unknown): value is MemoryUsageEntry {
  return (
    isRecord(value) &&
    typeof value.usageCount === 'number' &&
    Number.isInteger(value.usageCount) &&
    value.usageCount >= 0 &&
    validSignalCount(value.citationCount) &&
    validSignalCount(value.usageSignalCount) &&
    (value.lastUsedAt === null || isValidTimestamp(value.lastUsedAt)) &&
    isValidTimestamp(value.createdAt)
  );
}

function validSignalCount(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  );
}

function parseUsageFile(raw: string): UsageFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== USAGE_FILE_VERSION ||
    !isValidTimestamp(parsed.trackingSince) ||
    !isRecord(parsed.entries)
  ) {
    return null;
  }
  const entries: Record<string, MemoryUsageEntry> = {};
  const seenPaths = new Set<string>();
  for (const [fileKey, entry] of Object.entries(parsed.entries)) {
    const path = normalizeFilePath(fileKey);
    if (path === undefined || !isMemoryUsageEntry(entry)) {
      // One invalid row poisons the whole store: dropping just that row
      // would make it indistinguishable from "never used" while the retained
      // tracking window still authorized pruning. Treat the file as corrupt
      // so tracking reads as unavailable, and the next write recreates the
      // store with a fresh tracking window (corrupt-recreate semantics).
      return null;
    }
    if (seenPaths.has(path)) {
      // Two distinct on-disk keys normalizing to the same path (e.g.
      // "topics/a.md" and "./topics/a.md") means the file was not produced
      // by this writer, which only persists normalized keys. Letting the
      // later row silently win would drop a row whose loss reads as "never
      // used" while trackingSince stayed valid — the same hazard as any
      // other invalid row, so the same corrupt-store handling applies.
      return null;
    }
    seenPaths.add(path);
    // Rows written before topic identity was case-folded can hold one topic
    // under two spellings (`topics/Build.md` from a listing, `topics/build.md`
    // from an index link). They are one file on macOS and Windows, so the
    // rows merge: every recorded use is kept, and the persisted store moves
    // to the folded key on its next write.
    const identity = memoryFileIdentity(path);
    const existing = entries[identity];
    entries[identity] = existing
      ? mergeUsageEntries(existing, entry)
      : {
          usageCount: entry.usageCount,
          lastUsedAt: entry.lastUsedAt,
          createdAt: entry.createdAt,
          ...(entry.citationCount !== undefined
            ? { citationCount: entry.citationCount }
            : {}),
          ...(entry.usageSignalCount !== undefined
            ? { usageSignalCount: entry.usageSignalCount }
            : {}),
        };
  }
  return {
    version: USAGE_FILE_VERSION,
    trackingSince: parsed.trackingSince,
    entries,
  };
}

function latestTimestamp(
  left: string | null,
  right: string | null,
): string | null {
  if (left === null) return right;
  if (right === null) return left;
  return Date.parse(right) > Date.parse(left) ? right : left;
}

function mergeUsageEntries(
  left: MemoryUsageEntry,
  right: MemoryUsageEntry,
): MemoryUsageEntry {
  return {
    usageCount: left.usageCount + right.usageCount,
    ...(left.citationCount !== undefined || right.citationCount !== undefined
      ? {
          citationCount: (left.citationCount ?? 0) + (right.citationCount ?? 0),
        }
      : {}),
    ...(left.usageSignalCount !== undefined ||
    right.usageSignalCount !== undefined
      ? {
          usageSignalCount:
            (left.usageSignalCount ?? 0) + (right.usageSignalCount ?? 0),
        }
      : {}),
    lastUsedAt: latestTimestamp(left.lastUsedAt, right.lastUsedAt),
    createdAt:
      Date.parse(right.createdAt) < Date.parse(left.createdAt)
        ? right.createdAt
        : left.createdAt,
  };
}

/** A scope-relative path with separators and a leading `./` normalized. */
function normalizeFilePath(fileKey: string): string | undefined {
  const normalized = fileKey.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    !normalized ||
    normalized.length > MAX_FILE_KEY_LENGTH ||
    normalized.startsWith('/') ||
    normalized.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    return undefined;
  }
  return normalized;
}

/**
 * The key a file's usage is stored and looked up under: its normalized path,
 * with topics case-folded to their identity so every spelling of one topic
 * shares a row.
 */
function normalizeFileKey(fileKey: string): string | undefined {
  const path = normalizeFilePath(fileKey);
  return path === undefined ? undefined : memoryFileIdentity(path);
}

/** The usage row for a file, whatever spelling of its key the caller has. */
export function usageEntryFor(
  entries: ReadonlyMap<string, MemoryUsageEntry>,
  fileKey: string,
): MemoryUsageEntry | undefined {
  const key = normalizeFileKey(fileKey);
  return key === undefined ? undefined : entries.get(key);
}

function usageFilePath(scopeDir: string): string {
  return join(scopeDir, USAGE_FILENAME);
}

type UsageAdmission = () => boolean | Promise<boolean>;

class UsageWriteRefused extends Error {}

async function assertUsageWriteAdmitted(
  shouldContinue: UsageAdmission,
): Promise<void> {
  if (!(await shouldContinue())) throw new UsageWriteRefused();
}

async function writeFileAtomically(
  scopeDir: string,
  filePath: string,
  content: string,
  shouldContinue?: UsageAdmission,
  beforeRename?: () => Promise<void>,
): Promise<void> {
  const admit =
    shouldContinue &&
    ((): Promise<void> => assertUsageWriteAdmitted(shouldContinue));
  await assertMemoryAccessContained(scopeDir, filePath);
  await ensureOwnerOnlyDir(dirname(filePath), {
    trustedScopeRoot: scopeDir,
    ...(admit ? { beforeMutation: admit } : {}),
  });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await assertMemoryAccessContained(scopeDir, temporaryPath);
    if (admit) await admit();
    await writeFile(temporaryPath, content, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    await assertMemoryAccessContained(scopeDir, temporaryPath);
    await assertMemoryAccessContained(scopeDir, filePath);
    // Admission last: only microtasks between it and each rename attempt.
    const fence = async (): Promise<void> => {
      if (beforeRename) await beforeRename();
      if (admit) await admit();
    };
    await fence();
    await renameWithRetry(temporaryPath, filePath, { beforeRetry: fence });
  } catch (error) {
    try {
      await assertMemoryAccessContained(scopeDir, temporaryPath);
      if (admit) await admit();
      await unlink(temporaryPath).catch(() => undefined);
    } catch {
      // A refused scope is not touched for cleanup.
    }
    throw error;
  }
}

type UsageFileState =
  | { kind: 'present'; file: UsageFile }
  | { kind: 'missing' }
  | { kind: 'corrupt' };

async function loadUsageFileState(scopeDir: string): Promise<UsageFileState> {
  let raw: string | null;
  try {
    raw = await readMemoryText(usageFilePath(scopeDir), scopeDir);
  } catch (error) {
    if (error instanceof MemoryPathNotContainedError) throw error;
    return { kind: 'corrupt' };
  }
  if (raw === null) return { kind: 'missing' };
  const file = parseUsageFile(raw);
  return file === null ? { kind: 'corrupt' } : { kind: 'present', file };
}

// Serializes mutations per scope directory so overlapping read-modify-write
// cycles cannot lose updates. The chain tail never rejects; usage is
// advisory, so persistence failures are swallowed after being contained —
// but never silently: a failed mutation flags its scope in
// `failedMutationScopes` so readers stop treating the stale persisted rows
// as pruning evidence.
const mutationChains = new Map<string, Promise<void>>();

// Scopes whose most recent usage mutation failed to persist. While flagged,
// `readUsage` reports tracking as unavailable (pruning stays disabled) and
// the next mutation rebuilds the store from scratch with a fresh tracking
// window instead of trusting anything written before the failure. A scope is
// unflagged only by a subsequent successful full write.
const failedMutationScopes = new Set<string>();

async function isUsageInvalidPresent(scopeDir: string): Promise<boolean> {
  const markerPath = join(scopeDir, USAGE_INVALID_FILENAME);
  try {
    await assertMemoryAccessContained(scopeDir, markerPath);
    await lstat(markerPath);
    return true;
  } catch (error) {
    if (error instanceof MemoryPathNotContainedError) throw error;
    if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) {
      return false;
    }
    // Fail closed on unexpected stat errors (e.g. EACCES, EIO).
    return true;
  }
}

async function writeUsageInvalidMarker(
  scopeDir: string,
  shouldContinue?: UsageAdmission,
): Promise<void> {
  const markerPath = join(scopeDir, USAGE_INVALID_FILENAME);
  try {
    await assertMemoryAccessContained(scopeDir, markerPath);
    if (shouldContinue) await assertUsageWriteAdmitted(shouldContinue);
    await writeFile(markerPath, '1', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error instanceof MemoryPathNotContainedError) throw error;
    // EEXIST (already marked) or refusal/I/O error: in-memory flag still covers this process.
  }
}

async function runUsageMutationBody(
  scopeDir: string,
  chainKey: string,
  options: {
    createIfMissing: boolean;
    shouldContinue?: UsageAdmission | undefined;
  },
  mutate: (file: UsageFile) => void,
  verifyLockOwner: () => Promise<void>,
): Promise<void> {
  try {
    if (options.shouldContinue)
      await assertUsageWriteAdmitted(options.shouldContinue);
    const diskState = await loadUsageFileState(scopeDir);
    const invalidated = await isUsageInvalidPresent(scopeDir);
    const flagged = failedMutationScopes.has(chainKey) || invalidated;
    // Never fabricate or clear an invalidated/missing store on a delete-only
    // mutation: returning leaves the fail-closed state intact for a real write.
    if (!options.createIfMissing && (diskState.kind === 'missing' || flagged)) {
      return;
    }
    // After a failed mutation (in this process or across processes via
    // `.usage.invalid`), treat the persisted store as corrupt so a genuinely
    // fresh tracking window is written before clearing the invalidation marker.
    const state: UsageFileState = flagged ? { kind: 'corrupt' } : diskState;
    let file: UsageFile;
    if (state.kind === 'present') {
      file = state.file;
    } else {
      file = {
        version: USAGE_FILE_VERSION,
        trackingSince: new Date().toISOString(),
        entries: {},
      };
    }
    mutate(file);
    await writeFileAtomically(
      scopeDir,
      usageFilePath(scopeDir),
      `${JSON.stringify(file, null, 2)}\n`,
      options.shouldContinue,
      verifyLockOwner,
    );
    failedMutationScopes.delete(chainKey);
    const markerPath = join(scopeDir, USAGE_INVALID_FILENAME);
    await assertMemoryAccessContained(scopeDir, markerPath);
    await unlink(markerPath).catch(() => undefined);
  } catch (error) {
    failedMutationScopes.add(chainKey);
    if (error instanceof UsageWriteRefused) return;
    if (error instanceof MemoryPathNotContainedError) throw error;
    if (error instanceof UsageLockLostError) {
      await writeUsageInvalidMarker(scopeDir, options.shouldContinue);
      return;
    }
    const usagePath = usageFilePath(scopeDir);
    let unlinked = false;
    try {
      await assertMemoryAccessContained(scopeDir, usagePath);
      if (options.shouldContinue)
        await assertUsageWriteAdmitted(options.shouldContinue);
      await unlink(usagePath);
      unlinked = true;
    } catch (unlinkError) {
      if (isNodeError(unlinkError, 'ENOENT')) unlinked = true;
    }
    if (!unlinked) {
      await writeUsageInvalidMarker(scopeDir, options.shouldContinue);
    }
  }
}

const USAGE_LOCK_DIRNAME = '.usage.lock';
const USAGE_LOCK_TAKEOVER_DIRNAME = `${USAGE_LOCK_DIRNAME}.takeover`;
const USAGE_LOCK_OWNER_FILENAME = 'owner';
const USAGE_LOCK_STALE_MS = 15_000;
const USAGE_LOCK_TIMEOUT_MS = 5_000;
const USAGE_LOCK_RETRY_MIN_MS = 10;
const USAGE_LOCK_RETRY_MAX_MS = 100;
// Cross-process invalidation marker: written when a lock timeout or unlink
// failure flags a scope fail-closed across processes.
const USAGE_INVALID_FILENAME = '.usage.invalid';
const USAGE_TRANSIENT_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

class UsageLockTimeoutError extends Error {
  constructor() {
    super('Timed out waiting for local memory usage lock.');
    this.name = 'UsageLockTimeoutError';
  }
}

class UsageLockLostError extends Error {
  constructor() {
    super('Local memory usage lock was lost before commit.');
    this.name = 'UsageLockLostError';
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

function isTransientUsageLockError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    USAGE_TRANSIENT_RETRY_CODES.has(error.code)
  );
}

/**
 * Short-lived takeover mutex (`<scopeDir>/.usage.lock.takeover`) serializing
 * stale-lock cleanup and lock release so two processes never race to rename a
 * live `.usage.lock` out from under its holder.
 */
async function withUsageTakeoverMutex<T>(
  scopeDir: string,
  deadline: number,
  run: () => Promise<T>,
  shouldContinue?: UsageAdmission,
): Promise<T> {
  const mutexDir = join(scopeDir, USAGE_LOCK_TAKEOVER_DIRNAME);
  let retryMs = USAGE_LOCK_RETRY_MIN_MS;
  while (true) {
    if (shouldContinue) await assertUsageWriteAdmitted(shouldContinue);
    await assertMemoryAccessContained(scopeDir, mutexDir);
    try {
      await mkdir(mutexDir, { mode: 0o700 });
      break;
    } catch (error) {
      if (!isNodeError(error, 'EEXIST') && !isTransientUsageLockError(error)) {
        throw error;
      }
    }
    try {
      const info = await lstat(mutexDir);
      if (
        info.isSymbolicLink() ||
        !info.isDirectory() ||
        Date.now() - info.mtimeMs >= USAGE_LOCK_STALE_MS
      ) {
        const staleMutex = join(
          scopeDir,
          `${USAGE_LOCK_TAKEOVER_DIRNAME}.stale-${randomUUID()}`,
        );
        await renameWithRetry(mutexDir, staleMutex)
          .then(() =>
            rm(staleMutex, { recursive: true, force: true }).catch(
              () => undefined,
            ),
          )
          .catch(() => undefined);
      }
    } catch {
      // Removed concurrently.
    }
    if (Date.now() >= deadline) throw new UsageLockTimeoutError();
    await sleepMs(retryMs);
    retryMs = Math.min(retryMs * 2, USAGE_LOCK_RETRY_MAX_MS);
  }
  try {
    return await run();
  } finally {
    await rm(mutexDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Dedicated token-owned cross-process mutex (`<scopeDir>/.usage.lock`)
 * strictly nested below `<scopeDir>/.lock` (`withMemoryWriteLock`). Never
 * acquires the document scope lock, eliminating any lock-order cycle when
 * consolidation or cleanup flushes or reads usage while holding
 * `withMemoryWriteLock`.
 */
async function withUsageFileLock<T>(
  scopeDir: string,
  critical: (verifyOwner: () => Promise<void>) => Promise<T>,
  shouldContinue?: UsageAdmission,
): Promise<T> {
  const lockDir = join(scopeDir, USAGE_LOCK_DIRNAME);
  const ownerFile = join(lockDir, USAGE_LOCK_OWNER_FILENAME);
  const token = randomUUID();
  const admit =
    shouldContinue &&
    ((): Promise<void> => assertUsageWriteAdmitted(shouldContinue));
  await assertMemoryAccessContained(scopeDir, lockDir);
  if (admit) await admit();
  await ensureOwnerOnlyDir(scopeDir, {
    trustedScopeRoot: scopeDir,
    ...(admit ? { beforeMutation: admit } : {}),
  });

  const deadline = Date.now() + USAGE_LOCK_TIMEOUT_MS;
  let retryMs = USAGE_LOCK_RETRY_MIN_MS;
  while (true) {
    if (admit) await admit();
    await assertMemoryAccessContained(scopeDir, lockDir);
    const pendingDir = join(
      scopeDir,
      `${USAGE_LOCK_DIRNAME}.pending-${randomUUID()}`,
    );
    let created = false;
    try {
      await mkdir(pendingDir, { mode: 0o700 });
      await writeFile(join(pendingDir, USAGE_LOCK_OWNER_FILENAME), token, {
        mode: 0o600,
      });
      await rename(pendingDir, lockDir);
      created = true;
    } catch (error) {
      await rm(pendingDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
      if (
        !isNodeError(error, 'EEXIST') &&
        !isNodeError(error, 'ENOTEMPTY') &&
        !isNodeError(error, 'ENOTDIR') &&
        !isTransientUsageLockError(error)
      ) {
        throw error;
      }
    }
    if (created) break;

    let shouldInspectTakeover = false;
    try {
      const info = await lstat(lockDir);
      shouldInspectTakeover =
        info.isSymbolicLink() ||
        !info.isDirectory() ||
        Date.now() - info.mtimeMs >= USAGE_LOCK_STALE_MS;
    } catch (error) {
      if (!isNodeError(error, 'ENOENT') && !isTransientUsageLockError(error)) {
        throw error;
      }
    }

    if (shouldInspectTakeover) {
      await withUsageTakeoverMutex(
        scopeDir,
        deadline,
        async (): Promise<void> => {
          try {
            const info = await lstat(lockDir);
            if (
              info.isSymbolicLink() ||
              !info.isDirectory() ||
              Date.now() - info.mtimeMs >= USAGE_LOCK_STALE_MS
            ) {
              const staleTarget = join(
                scopeDir,
                `${USAGE_LOCK_DIRNAME}.stale-${randomUUID()}`,
              );
              await renameWithRetry(lockDir, staleTarget);
              await rm(staleTarget, { recursive: true, force: true }).catch(
                () => undefined,
              );
            }
          } catch {
            // Contended or already cleaned up; retry with deadline/backoff below.
          }
        },
        shouldContinue,
      );
    }

    if (Date.now() >= deadline) throw new UsageLockTimeoutError();
    await sleepMs(retryMs);
    retryMs = Math.min(retryMs * 2, USAGE_LOCK_RETRY_MAX_MS);
  }

  const verifyOwner = async (): Promise<void> => {
    const currentOwner = await readMemoryText(ownerFile, scopeDir).catch(
      () => null,
    );
    if (currentOwner !== token) throw new UsageLockLostError();
  };

  try {
    return await critical(verifyOwner);
  } finally {
    const releaseDeadline = Date.now() + USAGE_LOCK_TIMEOUT_MS;
    await withUsageTakeoverMutex(
      scopeDir,
      releaseDeadline,
      async (): Promise<void> => {
        const currentOwner = await readMemoryText(ownerFile, scopeDir).catch(
          () => null,
        );
        if (currentOwner !== token) return;
        const releasedTarget = join(
          scopeDir,
          `${USAGE_LOCK_DIRNAME}.released-${token}`,
        );
        try {
          await renameWithRetry(lockDir, releasedTarget);
          await rm(releasedTarget, { recursive: true, force: true }).catch(
            () => undefined,
          );
        } catch {
          const stillOwner = await readMemoryText(ownerFile, scopeDir).catch(
            () => null,
          );
          if (stillOwner === token) {
            await rm(lockDir, { recursive: true, force: true }).catch(
              () => undefined,
            );
          }
        }
      },
    ).catch(() => undefined);
  }
}

function enqueueUsageMutation(
  scopeDir: string,
  options: {
    createIfMissing: boolean;
    shouldContinue?: UsageAdmission | undefined;
  },
  mutate: (file: UsageFile) => void,
): Promise<void> {
  const chainKey = resolve(scopeDir);
  const previous = mutationChains.get(chainKey) ?? Promise.resolve();
  const next = previous.then(async (): Promise<void> => {
    try {
      if (options.shouldContinue)
        await assertUsageWriteAdmitted(options.shouldContinue);
      if (!options.createIfMissing) {
        const usagePath = usageFilePath(scopeDir);
        await assertMemoryAccessContained(scopeDir, usagePath);
        try {
          await lstat(usagePath);
        } catch (error) {
          if (isNodeError(error, 'ENOENT')) return;
        }
      }
      await withUsageFileLock(
        scopeDir,
        (verifyOwner) =>
          runUsageMutationBody(
            scopeDir,
            chainKey,
            options,
            mutate,
            verifyOwner,
          ),
        options.shouldContinue,
      );
    } catch (error) {
      if (error instanceof UsageWriteRefused) {
        failedMutationScopes.add(chainKey);
        return;
      }
      if (error instanceof MemoryPathNotContainedError) throw error;
      failedMutationScopes.add(chainKey);
      await writeUsageInvalidMarker(scopeDir, options.shouldContinue);
    }
  });
  mutationChains.set(
    chainKey,
    next.catch(() => undefined),
  );
  return next;
}

function normalizedUniqueKeys(fileKeys: Iterable<string>): string[] {
  return Array.from(
    new Set(
      Array.from(fileKeys)
        .map(normalizeFileKey)
        .filter((fileKey): fileKey is string => fileKey !== undefined),
    ),
  );
}

type UsageSignals = Pick<
  MemoryUsageEntry,
  'citationCount' | 'usageSignalCount'
>;

function applyUsageCounts(
  scopeDir: string,
  counts: ReadonlyMap<string, number>,
  usedAt: string,
  signals?: ReadonlyMap<string, UsageSignals>,
  shouldContinue?: UsageAdmission,
  replicaHook?: MemoryUsageReplicaHook,
): Promise<void> {
  // A synced replica also sends its uses to the cloud (design §15).
  if (!isBotMemoryScopeDir(scopeDir)) {
    (replicaHook ?? usageReplicaHookProvider?.())?.(scopeDir, counts, usedAt);
  }
  return enqueueUsageMutation(
    scopeDir,
    { createIfMissing: true, shouldContinue },
    (file): void => {
      for (const [fileKey, count] of Array.from(counts)) {
        const existing = file.entries[fileKey];
        const signal = signals?.get(fileKey);
        file.entries[fileKey] = {
          ...existing,
          usageCount: (existing?.usageCount ?? 0) + count,
          lastUsedAt: usedAt,
          createdAt: existing?.createdAt ?? usedAt,
          ...(signal?.citationCount !== undefined
            ? {
                citationCount:
                  (existing?.citationCount ?? 0) + signal.citationCount,
              }
            : {}),
          ...(signal?.usageSignalCount !== undefined
            ? {
                usageSignalCount:
                  (existing?.usageSignalCount ?? 0) + signal.usageSignalCount,
              }
            : {}),
        };
      }
    },
  );
}

/** One citation and/or distinctive-term signal per delivered file per turn. */
export async function recordUsageSignals(
  scopeDir: string,
  signals: readonly {
    fileKey: string;
    citationCount: number;
    usageSignalCount: number;
  }[],
): Promise<void> {
  const positive = new Map<string, UsageSignals>();
  for (const signal of signals) {
    if (signal.citationCount <= 0 && signal.usageSignalCount <= 0) continue;
    const key = normalizeFileKey(signal.fileKey);
    if (key === undefined) continue;
    const existing = positive.get(key);
    // One positive use per file per turn, including aliases of the same topic.
    positive.set(key, {
      citationCount: Math.max(
        existing?.citationCount ?? 0,
        signal.citationCount,
      ),
      usageSignalCount: Math.max(
        existing?.usageSignalCount ?? 0,
        signal.usageSignalCount,
      ),
    });
  }
  if (positive.size === 0) return;
  flushPendingUsageFor(scopeDir);
  // Use the same mutation and replica hook as reads/injections. Detailed
  // evidence stays local; sync receives only the existing generic use delta.
  await applyUsageCounts(
    scopeDir,
    new Map([...positive.keys()].map((key) => [key, 1])),
    new Date().toISOString(),
    positive,
  );
}

/** Delay before batched usage reaches disk; readers flush it first. */
export const USAGE_BATCH_DELAY_MS = 2_000;

/**
 * File keys a use names but that are costly to find, such as the topics an
 * index excerpt links. They are resolved when the batch is applied, never on
 * the path that records the use.
 */
export type DeferredUsageKeys = () => Iterable<string>;

interface PendingUsage {
  scopeDir: string;
  counts: Map<string, number>;
  /** One entry per recorded use, each counted once when resolved. */
  deferred: DeferredUsageKeys[];
  usedAt: string;
  timer: ReturnType<typeof setTimeout>;
}

// Uses recorded on hot paths (memory injection on every chat turn) wait here
// briefly so a burst of turns costs one usage.json write per scope. Every
// mutation and read of a scope applies them first, so prune revalidation
// never sees a store that is missing a recorded use.
const pendingUsage = new Map<string, PendingUsage>();

function flushPendingUsageFor(
  scopeDir: string,
  shouldContinue?: UsageAdmission,
): void {
  const chainKey = resolve(scopeDir);
  const pending = pendingUsage.get(chainKey);
  if (!pending) return;
  pendingUsage.delete(chainKey);
  clearTimeout(pending.timer);
  for (const resolveKeys of pending.deferred) {
    let fileKeys: string[];
    try {
      fileKeys = normalizedUniqueKeys(resolveKeys());
    } catch {
      // A use whose keys cannot be resolved still keeps the batch's other
      // uses; it simply names nothing more.
      continue;
    }
    for (const fileKey of fileKeys) {
      pending.counts.set(fileKey, (pending.counts.get(fileKey) ?? 0) + 1);
    }
  }
  if (pending.counts.size === 0) return;
  void applyUsageCounts(
    pending.scopeDir,
    pending.counts,
    pending.usedAt,
    undefined,
    shouldContinue,
  ).catch(() => undefined);
}

export async function flushPendingMemoryUsageForScope(
  scopeDir: string,
  shouldContinue?: UsageAdmission,
): Promise<void> {
  flushPendingUsageFor(scopeDir, shouldContinue);
  await mutationChains.get(resolve(scopeDir));
}

/**
 * Counts a use without waiting for the write, batching repeated uses of the
 * same scope into one write after {@link USAGE_BATCH_DELAY_MS}.
 * `deferredKeys` names more files of the same use (none of them in
 * `fileKeys`), resolved only when the
 * batch is applied (after the delay, or before any read or mutation of the
 * scope), so the caller pays nothing to find them.
 */
export function recordUsageSoon(
  scopeDir: string,
  fileKeys: string[],
  deferredKeys?: DeferredUsageKeys,
): void {
  const normalizedKeys = normalizedUniqueKeys(fileKeys);
  if (normalizedKeys.length === 0 && deferredKeys === undefined) return;
  const chainKey = resolve(scopeDir);
  let pending = pendingUsage.get(chainKey);
  if (!pending) {
    const timer = setTimeout(() => {
      flushPendingUsageFor(scopeDir);
    }, USAGE_BATCH_DELAY_MS);
    timer.unref?.();
    pending = { scopeDir, counts: new Map(), deferred: [], usedAt: '', timer };
    pendingUsage.set(chainKey, pending);
  }
  pending.usedAt = new Date().toISOString();
  if (deferredKeys !== undefined) pending.deferred.push(deferredKeys);
  for (const fileKey of normalizedKeys) {
    pending.counts.set(fileKey, (pending.counts.get(fileKey) ?? 0) + 1);
  }
}

/** Writes every batched use now; for shutdown. */
export async function flushPendingUsage(): Promise<void> {
  const scopes = Array.from(
    pendingUsage.values(),
    (pending) => pending.scopeDir,
  );
  for (const scopeDir of scopes) flushPendingUsageFor(scopeDir);
  await Promise.all(
    scopes.map(
      (scopeDir): Promise<void> =>
        mutationChains.get(resolve(scopeDir)) ?? Promise.resolve(),
    ),
  );
}

/** `replicaHook`, when given, takes the place of the host-wide provider. */
export async function recordUsage(
  scopeDir: string,
  fileKeys: string[],
  shouldContinue?: UsageAdmission,
  replicaHook?: MemoryUsageReplicaHook,
): Promise<void> {
  const normalizedKeys = normalizedUniqueKeys(fileKeys);
  if (normalizedKeys.length === 0) return;
  flushPendingUsageFor(scopeDir, shouldContinue);
  await applyUsageCounts(
    scopeDir,
    new Map(normalizedKeys.map((fileKey) => [fileKey, 1])),
    new Date().toISOString(),
    undefined,
    shouldContinue,
    replicaHook,
  );
}

export async function seedEntry(
  scopeDir: string,
  fileKey: string,
  shouldContinue?: UsageAdmission,
): Promise<void> {
  const normalizedKey = normalizeFileKey(fileKey);
  if (normalizedKey === undefined) return;
  flushPendingUsageFor(scopeDir, shouldContinue);
  await enqueueUsageMutation(
    scopeDir,
    { createIfMissing: true, shouldContinue },
    (file): void => {
      if (file.entries[normalizedKey] === undefined) {
        file.entries[normalizedKey] = {
          usageCount: 0,
          lastUsedAt: null,
          createdAt: new Date().toISOString(),
        };
      }
    },
  );
}

export async function deleteUsageEntries(
  scopeDir: string,
  fileKeys: Iterable<string>,
  shouldContinue?: UsageAdmission,
): Promise<void> {
  const normalizedKeys = Array.from(fileKeys)
    .map(normalizeFileKey)
    .filter((fileKey): fileKey is string => fileKey !== undefined);
  if (normalizedKeys.length === 0) return;
  flushPendingUsageFor(scopeDir, shouldContinue);
  // Deleting rows never restarts tracking for a healthy store; a missing
  // store stays missing rather than being created just to delete from it.
  await enqueueUsageMutation(
    scopeDir,
    { createIfMissing: false, shouldContinue },
    (file): void => {
      for (const fileKey of normalizedKeys) {
        delete file.entries[fileKey];
      }
    },
  );
}

export async function readUsage(
  scopeDir: string,
  options: { flush?: boolean } = {},
): Promise<MemoryUsageSnapshot> {
  const chainKey = resolve(scopeDir);
  if (options.flush !== false) flushPendingUsageFor(scopeDir);
  // Join the per-scope mutation chain so any in-flight recordUsage write
  // settles before the read. Without this, a prune revalidation could
  // observe the pre-write zero-count snapshot for a topic whose usage bump
  // is mid-write and archive a just-used file. The chain tail never
  // rejects, and the failure flag is checked after it settles so a failed
  // in-flight mutation is also seen.
  await (mutationChains.get(chainKey) ?? Promise.resolve());
  if (failedMutationScopes.has(chainKey)) {
    // A mutation for this scope failed to persist, so the rows on disk may
    // be missing a usage bump that actually happened. Fail closed: report
    // tracking unavailable until a successful write rebuilds the store.
    return { trackingSince: null, entries: new Map() };
  }
  // Check the cross-process invalidation marker: another process may have
  // flagged its failure to acquire the lock (and thus lost usage bumps) in a
  // form this process can observe even without sharing in-memory state.
  if (await isUsageInvalidPresent(scopeDir)) {
    return { trackingSince: null, entries: new Map() };
  }
  const state = await loadUsageFileState(scopeDir);
  if (
    state.kind !== 'present' ||
    (options.flush === false && pendingUsage.has(chainKey))
  ) {
    // Absent or unreadable usage data is "unknown", never "zero". Callers
    // must not use this snapshot as pruning evidence; the next successful
    // write recreates the store with a fresh trackingSince.
    return { trackingSince: null, entries: new Map() };
  }
  return {
    trackingSince: state.file.trackingSince,
    entries: new Map(Object.entries(state.file.entries)),
  };
}
