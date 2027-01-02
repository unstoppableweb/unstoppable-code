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
      return null;
    }
    if (seenPaths.has(path)) {
      return null;
    }
    seenPaths.add(path);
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

function normalizeFileKey(fileKey: string): string | undefined {
  const path = normalizeFilePath(fileKey);
  return path === undefined ? undefined : memoryFileIdentity(path);
}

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
    } catch {}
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

const mutationChains = new Map<string, Promise<void>>();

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
    if (!options.createIfMissing && (diskState.kind === 'missing' || flagged)) {
      return;
    }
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
    } catch {}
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
          } catch {}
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
  await applyUsageCounts(
    scopeDir,
    new Map([...positive.keys()].map((key) => [key, 1])),
    new Date().toISOString(),
    positive,
  );
}

export const USAGE_BATCH_DELAY_MS = 2_000;

export type DeferredUsageKeys = () => Iterable<string>;

interface PendingUsage {
  scopeDir: string;
  counts: Map<string, number>;
  deferred: DeferredUsageKeys[];
  usedAt: string;
  timer: ReturnType<typeof setTimeout>;
}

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
  await (mutationChains.get(chainKey) ?? Promise.resolve());
  if (failedMutationScopes.has(chainKey)) {
    return { trackingSince: null, entries: new Map() };
  }
  if (await isUsageInvalidPresent(scopeDir)) {
    return { trackingSince: null, entries: new Map() };
  }
  const state = await loadUsageFileState(scopeDir);
  if (
    state.kind !== 'present' ||
    (options.flush === false && pendingUsage.has(chainKey))
  ) {
    return { trackingSince: null, entries: new Map() };
  }
  return {
    trackingSince: state.file.trackingSince,
    entries: new Map(Object.entries(state.file.entries)),
  };
}
