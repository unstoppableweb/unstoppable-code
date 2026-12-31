import { AsyncLocalStorage } from 'node:async_hooks';
import type { BigIntStats, Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import {
  constants,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { FolderCommitEntry } from '@canopy/core-platform';
import { isPathInside } from '@canopy/execution-engine/node/lib/path-safety';
import {
  registeredBotMemoryFolderCommit,
  type BotMemoryFolderCommit,
} from './bot-memory-commit';
import {
  botIdForMemoryScopeDir,
  botMemoryDirUnder,
  isBotMemoryScopeDir,
  registeredMemoryDataDir,
} from './bot-memory-paths';
export { isBotMemoryScopeDir } from './bot-memory-paths';

// Owner-only permissions for memory data at rest. Node accepts `mode` on all
// platforms; on Windows it is effectively a no-op, which is the intended
// graceful degradation (no chmod calls that could throw there).
export const MEMORY_DIR_MODE = 0o700;
export const MEMORY_FILE_MODE = 0o600;

function botMemoryScopeForPath(path: string): string | null {
  const components = resolve(path).split(sep);
  for (let index = 2; index < components.length; index += 1) {
    if (components[index] !== 'memory') continue;
    const candidateScope = resolve(components.slice(0, index + 1).join(sep));
    if (botIdForMemoryScopeDir(candidateScope) !== null) return candidateScope;
  }
  return null;
}

export function isNodeError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

/** Resolve an explicitly trusted scope link before opening its directory. */
async function resolveLinkedMemoryScope(scopeDir: string): Promise<string> {
  let parent: string;
  let target: string;
  try {
    parent = await realpath(dirname(scopeDir));
    target = await readlink(join(parent, basename(scopeDir)));
  } catch (error) {
    if (isNodeError(error, 'EINVAL') || isNodeError(error, 'ENOENT')) {
      return scopeDir;
    }
    throw error;
  }
  // Interpret relative targets from the same parent used to read the link.
  // Leave any ".." components for realpath to resolve after following links.
  const targetPath = isAbsolute(target) ? target : `${parent}${sep}${target}`;
  return realpath(targetPath);
}

export async function ensureOwnerOnlyDir(
  directory: string,
  options?: {
    /** A user or project scope root that may itself be a trusted link. */
    trustedScopeRoot?: string;
    /** Runs before each mutation; throws to stop it. */
    beforeMutation?: () => Promise<void>;
  },
): Promise<void> {
  const botScopeDir = botMemoryScopeForPath(directory);
  const scopeDir = botScopeDir ?? directory;
  const beforeMutation = options?.beforeMutation;
  await assertMemoryAccessContained(scopeDir, directory);
  if (beforeMutation) await beforeMutation();
  await assertMemoryWriteAdmitted();
  // Windows has no POSIX modes.
  const hasPosixModes = hostOperatingSystem() !== 'win32';
  // A Bot memory folder is never reached through a link, not even its root.
  const trustedScopeRoot =
    botScopeDir === null ? options?.trustedScopeRoot : undefined;
  const directoryToOpen =
    hasPosixModes &&
    trustedScopeRoot !== undefined &&
    resolve(directory) === resolve(trustedScopeRoot)
      ? await resolveLinkedMemoryScope(directory)
      : directory;
  if (directoryToOpen === directory) {
    await mkdir(directory, { recursive: true, mode: MEMORY_DIR_MODE });
  }
  if (!hasPosixModes) return;

  // mkdir's mode only applies on creation; tighten pre-existing directories
  // using the opened directory so a replacement path cannot redirect chmod.
  await assertMemoryAccessContained(scopeDir, directory);
  if (beforeMutation) await beforeMutation();
  await assertMemoryWriteAdmitted();
  const handle = await open(
    directoryToOpen,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await handle.chmod(MEMORY_DIR_MODE);
  } finally {
    await handle.close();
  }
}

/**
 * A memory path that is a symbolic link or junction, lies under one, or
 * resolves outside its scope directory. `linkedPath` is the first component
 * that broke containment.
 */
export class MemoryPathNotContainedError extends Error {
  constructor(readonly linkedPath: string) {
    super(`${linkedPath} is a link or leads outside its memory folder`);
    this.name = 'MemoryPathNotContainedError';
  }
}

/** A Bot memory commit while the host could not load its folder handles. */
export class MemoryFolderCommitUnavailableError extends Error {
  readonly code = 'ERR_MEMORY_FOLDER_COMMIT_UNAVAILABLE';

  constructor(readonly path: string) {
    super(`${path} cannot be changed: Bot memory commits are unavailable`);
    this.name = 'MemoryFolderCommitUnavailableError';
  }
}

/**
 * Refuses any linked component from `<data>/bots` through `memory`, then
 * checks the deepest existing component against the real data root. The data
 * root itself may be linked; Bot-owned directories below it may not be.
 */
export async function assertBotMemoryScopePathContained(
  scopeDir: string,
  dataDir: string | null = registeredMemoryDataDir(),
): Promise<void> {
  const botId = botIdForMemoryScopeDir(scopeDir, dataDir);
  if (botId === null || dataDir === null) return;
  const projectedScopeDir = resolve(botMemoryDirUnder(dataDir, botId));
  if (resolve(scopeDir) !== projectedScopeDir) {
    throw new MemoryPathNotContainedError(scopeDir);
  }

  const botsRoot = dirname(dirname(projectedScopeDir));
  const dataRoot = dirname(botsRoot);
  let realDataRoot: string;
  try {
    realDataRoot = await realpath(dataRoot);
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      try {
        await lstat(dataRoot);
      } catch (lstatError) {
        if (isNodeError(lstatError, 'ENOENT')) return;
        throw new MemoryPathNotContainedError(dataRoot);
      }
    }
    throw new MemoryPathNotContainedError(dataRoot);
  }

  const trustedBotsRoot = join(realDataRoot, 'bots');
  const components = [botsRoot, join(botsRoot, botId), resolve(scopeDir)];
  let deepest = dataRoot;
  for (const component of components) {
    let info: Stats;
    try {
      info = await lstat(component);
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) break;
      throw new MemoryPathNotContainedError(component);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new MemoryPathNotContainedError(component);
    }
    deepest = component;
  }
  if (deepest === dataRoot) return;

  let deepestReal: string;
  try {
    deepestReal = await realpath(deepest);
  } catch {
    throw new MemoryPathNotContainedError(deepest);
  }
  if (deepestReal !== join(trustedBotsRoot, relative(botsRoot, deepest))) {
    throw new MemoryPathNotContainedError(deepest);
  }
}

/** More links than any real path follows; past it a path is a loop. */
const MAX_LINK_HOPS = 40;

/**
 * The real path of `path`, or of its deepest existing ancestor joined with
 * the missing rest. `strict` (a Bot scope) refuses a link whose target is
 * missing and any path that cannot be resolved. Otherwise a resolution
 * failure keeps the meaning it had before the Bot scope: a link whose target
 * is missing resolves to where that target would be, so the caller's own
 * access finds no file, and a path that cannot be resolved (a link loop, a
 * folder it may not search) is returned as it is, so the caller's own access
 * fails as it always did.
 */
async function resolveExistingMemoryPath(
  path: string,
  strict: boolean,
  hops = 0,
): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isNodeError(error, 'ENOENT') && !isNodeError(error, 'ENOTDIR')) {
      if (strict) throw new MemoryPathNotContainedError(path);
      return resolve(path);
    }
  }
  let info: Stats | undefined;
  try {
    info = await lstat(path);
  } catch (error) {
    if (!isNodeError(error, 'ENOENT') && !isNodeError(error, 'ENOTDIR')) {
      if (strict) throw new MemoryPathNotContainedError(path);
      return resolve(path);
    }
  }
  const parent = dirname(path);
  if (info !== undefined) {
    if (strict) throw new MemoryPathNotContainedError(path);
    if (!info.isSymbolicLink() || hops >= MAX_LINK_HOPS) return resolve(path);
    let target: string;
    try {
      target = await readlink(path);
    } catch {
      return resolve(path);
    }
    // Leave any ".." in a relative target for realpath, as the system does.
    const parentReal = await resolveExistingMemoryPath(parent, false, hops + 1);
    return resolveExistingMemoryPath(
      isAbsolute(target) ? target : `${parentReal}${sep}${target}`,
      false,
      hops + 1,
    );
  }
  if (parent === path) throw new MemoryPathNotContainedError(path);
  return join(
    await resolveExistingMemoryPath(parent, strict, hops),
    basename(path),
  );
}

/**
 * Rejects with {@link MemoryPathNotContainedError} unless `path` stays in
 * `scopeDir`: every existing component below the scope directory is a real
 * file or directory, never a symbolic link or junction (lstat reports both
 * as links), and the deepest existing one resolves inside the scope
 * directory's real path, which also catches other reparse points. Missing
 * components pass, so a write may create them. The scope directory itself
 * is trusted as it is reached; a data root may be linked. A Bot scope also
 * refuses any link from `<data>/bots` down to its folder, and no other
 * scope's root or path may resolve into Bot storage.
 */
export async function assertMemoryPathContained(
  scopeDir: string,
  path: string,
): Promise<void> {
  await checkedMemoryPath(scopeDir, path, true);
}

/**
 * The containment of a Bot scope read or write, as in
 * {@link assertMemoryPathContained}. A user or project scope keeps following
 * the links below its folder as before; it refuses only a path outside the
 * folder, or a root or path that resolves into Bot storage.
 */
export async function assertMemoryAccessContained(
  scopeDir: string,
  path: string,
  dataDir?: string,
): Promise<void> {
  await checkedMemoryPath(scopeDir, path, false, dataDir);
}

/** Whether {@link assertMemoryAccessContained} admits `path`. */
export async function isMemoryAccessContained(
  scopeDir: string,
  path: string,
): Promise<boolean> {
  try {
    await assertMemoryAccessContained(scopeDir, path);
    return true;
  } catch (error) {
    if (error instanceof MemoryPathNotContainedError) return false;
    throw error;
  }
}

/** The link rule of {@link assertMemoryPathContained} below a scope root. */
async function assertNoLinkBelowScope(
  root: string,
  target: string,
): Promise<void> {
  if (target === root) return;
  let deepest = root;
  for (const segment of relative(root, target).split(sep)) {
    const next = join(deepest, segment);
    let info: Stats;
    try {
      info = await lstat(next);
    } catch (error) {
      if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) break;
      throw error;
    }
    if (info.isSymbolicLink()) throw new MemoryPathNotContainedError(next);
    deepest = next;
  }
  if (deepest === root) return;
  const [rootReal, deepestReal] = await Promise.all([
    realpath(root),
    realpath(deepest),
  ]);
  if (deepestReal === rootReal || !isPathInside(rootReal, deepestReal)) {
    throw new MemoryPathNotContainedError(deepest);
  }
}

async function checkedMemoryPath(
  scopeDir: string,
  path: string,
  refuseLinksBelowScope: boolean,
  explicitDataDir?: string,
): Promise<string> {
  const root = resolve(scopeDir);
  const target = resolve(path);
  if (root !== target && !isPathInside(root, target)) {
    throw new MemoryPathNotContainedError(path);
  }
  const dataDir = explicitDataDir ?? registeredMemoryDataDir();
  if (dataDir === null) throw new MemoryPathNotContainedError(path);
  if (!isBotMemoryScopeDir(scopeDir, dataDir)) {
    if (refuseLinksBelowScope) await assertNoLinkBelowScope(root, target);
    // Outside a Bot scope a link whose target is missing, or a path that
    // cannot be resolved, is the caller's missing or unreadable file, as
    // before the Bot scope; only Bot storage is refused here.
    const rootReal = await resolveExistingMemoryPath(root, false);
    const targetReal =
      root === target
        ? rootReal
        : await resolveExistingMemoryPath(target, false);
    const botsRoot = join(
      await resolveExistingMemoryPath(resolve(dataDir), false),
      'bots',
    );
    if (rootReal === botsRoot || isPathInside(botsRoot, rootReal)) {
      throw new MemoryPathNotContainedError(scopeDir);
    }
    if (targetReal === botsRoot || isPathInside(botsRoot, targetReal)) {
      throw new MemoryPathNotContainedError(path);
    }
    return targetReal;
  }

  const dataRoot = resolve(dataDir);
  const botsRoot = join(
    await resolveExistingMemoryPath(dataRoot, true),
    'bots',
  );
  await assertBotMemoryScopePathContained(scopeDir, dataDir);
  if (target !== root) {
    let component = root;
    for (const segment of relative(root, target).split(sep)) {
      component = join(component, segment);
      let info: Stats;
      try {
        info = await lstat(component);
      } catch (error) {
        if (isNodeError(error, 'ENOENT')) break;
        throw new MemoryPathNotContainedError(component);
      }
      if (info.isSymbolicLink())
        throw new MemoryPathNotContainedError(component);
    }
  }
  const targetReal = await resolveExistingMemoryPath(target, true);
  if (targetReal !== join(botsRoot, relative(join(dataRoot, 'bots'), target))) {
    throw new MemoryPathNotContainedError(path);
  }
  return targetReal;
}

/**
 * Opens a memory file for reading after its containment check, refusing a
 * handle that is not the checked file. A Bot scope refuses anything but a
 * regular file reached without a link. A user or project scope reads what
 * it always read; when a write replaced the file between the check and the
 * open, the handle is kept only if the path, checked again, now leads to it.
 */
export async function openContainedMemoryFile(
  scopeDir: string,
  path: string,
  dataDir?: string,
): Promise<FileHandle> {
  const bot = isBotMemoryScopeDir(
    scopeDir,
    dataDir ?? registeredMemoryDataDir(),
  );
  const identity = async (): Promise<BigIntStats> =>
    stat(await checkedMemoryPath(scopeDir, path, false, dataDir), {
      bigint: true,
    });
  const expected = await identity();
  if (bot && !expected.isFile()) throw new MemoryPathNotContainedError(path);
  let handle: FileHandle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY |
        constants.O_NONBLOCK |
        (bot ? constants.O_NOFOLLOW : 0),
    );
  } catch (error) {
    if (bot && isNodeError(error, 'ELOOP'))
      throw new MemoryPathNotContainedError(path);
    throw error;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    const same = (checked: BigIntStats): boolean =>
      opened.dev === checked.dev && opened.ino === checked.ino;
    if (bot) {
      if (!opened.isFile() || !same(expected)) {
        throw new MemoryPathNotContainedError(path);
      }
    } else if (!same(expected) && !same(await identity())) {
      throw new MemoryPathNotContainedError(path);
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Whether `path` stays in `scopeDir` (see {@link assertMemoryPathContained}). */
export async function isMemoryPathContained(
  scopeDir: string,
  path: string,
): Promise<boolean> {
  try {
    await assertMemoryPathContained(scopeDir, path);
    return true;
  } catch (error) {
    if (error instanceof MemoryPathNotContainedError) return false;
    throw error;
  }
}

/**
 * {@link ensureOwnerOnlyDir} for a directory in `scopeDir`, refusing one
 * below the scope root that is a link or under one before anything is
 * created or chmodded.
 */
export async function ensureOwnerOnlyMemoryDir(
  scopeDir: string,
  directory: string,
): Promise<void> {
  await assertMemoryPathContained(scopeDir, directory);
  await ensureOwnerOnlyDir(directory, { trustedScopeRoot: scopeDir });
}

/** A scope lock a critical section holds (see `withMemoryScopeLock`). */
export interface HeldMemoryScopeLock {
  readonly token?: string;
  assertHeld(): Promise<void>;
}

interface ScopeLockHold {
  lock: HeldMemoryScopeLock;
  active: boolean;
}

const heldScopeLocks = new AsyncLocalStorage<readonly ScopeLockHold[]>();

export function heldMemoryScopeLockId(): string {
  const locks = heldScopeLocks.getStore();
  const hold = locks?.[locks.length - 1];
  if (!hold?.active || !hold.lock.token)
    throw new Error('Memory scope lock required');
  return hold.lock.token;
}

type MemoryWriteBarrier = <T>(critical: () => Promise<T>) => Promise<T>;
const writeBarrier = new AsyncLocalStorage<MemoryWriteBarrier>();

/** Serialize the scope's locked writes (including read backfills) with an
 * external authority. Never hold its lock while queued for the scope. */
export function runWithMemoryWriteBarrier<T>(
  barrier: MemoryWriteBarrier,
  operation: () => Promise<T>,
): Promise<T> {
  return writeBarrier.run(barrier, operation);
}

export type MemoryWriteAdmission = () => boolean | Promise<boolean>;

export class LocalMemoryWriteAdmissionError extends Error {
  constructor() {
    super('Local memory write is no longer admitted.');
    this.name = 'LocalMemoryWriteAdmissionError';
  }
}

const writeAdmission = new AsyncLocalStorage<
  MemoryWriteAdmission | undefined
>();

export function runWithMemoryWriteAdmission<T>(
  shouldContinue: MemoryWriteAdmission | undefined,
  write: () => Promise<T>,
): Promise<T> {
  return writeAdmission.run(shouldContinue, write);
}

export async function assertMemoryWriteAdmitted(): Promise<void> {
  const shouldContinue = writeAdmission.getStore();
  if (shouldContinue !== undefined && !(await shouldContinue())) {
    throw new LocalMemoryWriteAdmissionError();
  }
}

/** Runs `critical` as a section holding `lock`, nested in any outer one. */
export async function runHoldingMemoryScopeLock<T>(
  lock: HeldMemoryScopeLock,
  critical: () => Promise<T>,
): Promise<T> {
  const hold: ScopeLockHold = { lock, active: true };
  const barrier = writeBarrier.getStore();
  try {
    return await heldScopeLocks.run(
      [...(heldScopeLocks.getStore() ?? []), hold],
      barrier ? (): Promise<T> => barrier(critical) : critical,
    );
  } finally {
    hold.active = false;
  }
}

/**
 * Call right before each write commit (a rename, link, create or delete of a
 * memory file). Inside a section holding scope locks it rejects with
 * `LocalMemoryScopeLockLostError` once another process has taken one over,
 * so a holder never commits a write after losing its lock. Elsewhere, and
 * in work a section leaves running after it ends, it does nothing.
 */
export async function assertMemoryScopeLockHeld(): Promise<void> {
  for (const hold of heldScopeLocks.getStore() ?? []) {
    if (hold.active) await hold.lock.assertHeld();
  }
}

export interface MemoryFileTimes {
  atime: Date;
  mtime: Date;
}

const WRITE_TEMP_PREFIX = '.memory-write-';
const WRITE_TEMP_PATTERN = /^\.memory-write-[0-9a-f-]{36}\.tmp$/;
const UNLOCKED_TEMP_PREFIX = '.memory-unlocked-';
const RETIRE_TEMP_PATTERN = /^\.memory-retire-[0-9a-f-]{36}\.tmp$/;

type MemoryCommitOperation = 'rename' | 'link' | 'unlink';

function identityText(info: BigIntStats): string {
  return `${BigInt.asUintN(64, info.dev)}:${BigInt.asUintN(64, info.ino)}`;
}

/**
 * What a Bot memory commit checks of `path` right before it runs: its
 * components below `base` (`<data>/bots`), its parent folder's identity and
 * the regular file it names, or `absent` for a target that is free. A
 * missing source rejects with ENOENT, as a rename of it would.
 *
 * An identity is a device and inode number. A file removed and recreated
 * in the same checked folder can get the old inode number back (ext4 does
 * this), so it reads as the same entry. That is the documented in-folder
 * entry window: the commit still runs inside the checked folder and does not
 * follow a link at the final name.
 */
async function folderCommitEntry(
  base: string,
  path: string,
  source: boolean,
): Promise<FolderCommitEntry> {
  const below = relative(base, resolve(path));
  const components = below.split(sep);
  if (below === '' || isAbsolute(below) || components.includes('..')) {
    throw new MemoryPathNotContainedError(path);
  }
  const folder = await lstat(dirname(resolve(path)), { bigint: true });
  if (!folder.isDirectory()) throw new MemoryPathNotContainedError(path);
  let entry = 'absent';
  try {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile()) throw new MemoryPathNotContainedError(path);
    entry = identityText(info);
  } catch (error) {
    if (source || !isNodeError(error, 'ENOENT')) throw error;
  }
  return { components, folder: identityText(folder), entry };
}

/**
 * Runs a Bot memory commit through checked folder handles (CAN-7392). The
 * folders and entries are the ones read here, after the callers' own
 * containment checks, and the addon refuses the commit unless it reaches
 * those same folders from the real `<data>/bots` without following a link
 * and finds those same entries there. A changed side is refused as not
 * contained; an errno from the call keeps its code, as a Node call's would.
 */
async function commitThroughFolderHandles(
  commit: BotMemoryFolderCommit,
  operation: MemoryCommitOperation,
  from: string,
  to?: string,
): Promise<void> {
  if (commit === 'unavailable') {
    throw new MemoryFolderCommitUnavailableError(from);
  }
  const dataDir = registeredMemoryDataDir();
  if (dataDir === null) throw new MemoryPathNotContainedError(from);
  const anchor = join(await realpath(resolve(dataDir)), 'bots');
  const base = join(resolve(dataDir), 'bots');
  const source = await folderCommitEntry(base, from, true);
  const target =
    to === undefined ? undefined : await folderCommitEntry(base, to, false);
  try {
    commit(operation, anchor, source, target);
  } catch (error) {
    if (isNodeError(error, 'ERR_MEMORY_FOLDER_CHANGED')) {
      throw new MemoryPathNotContainedError(to ?? from);
    }
    throw error;
  }
}

/** The handle commit for a Bot scope; null commits by path. */
function botFolderCommit(scopeDir: string): BotMemoryFolderCommit | null {
  return isBotMemoryScopeDir(scopeDir)
    ? registeredBotMemoryFolderCommit()
    : null;
}

/**
 * Refuses a Bot memory write up front while its commit is unavailable, so
 * it leaves no temp file it could not remove.
 */
function assertBotMemoryCommitAvailable(scopeDir: string, path: string): void {
  if (botFolderCommit(scopeDir) === 'unavailable') {
    throw new MemoryFolderCommitUnavailableError(path);
  }
}

// On Windows a scanner or reader holding a memory file open briefly causes
// rename() to fail with EPERM/EACCES/EBUSY; five retries with linear backoff
// match the durable-write pattern used for bot files (CAN-9910).
const MEMORY_RENAME_MAX_RETRIES = 5;
const MEMORY_RENAME_RETRY_STEP_MS = 50;

function isTransientMemoryRenameError(error: unknown): boolean {
  return (
    isNodeError(error, 'EPERM') ||
    isNodeError(error, 'EACCES') ||
    isNodeError(error, 'EBUSY')
  );
}

interface CommitRenameOptions {
  /**
   * Revalidated immediately before every rename attempt (including after
   * transient retry backoff). Returning `false` aborts without renaming;
   * throwing propagates immediately.
   */
  beforeAttempt?: (attempt: number) => Promise<boolean | void>;
  /** Maximum transient retry count; defaults to `MEMORY_RENAME_MAX_RETRIES`. */
  maxRetries?: number;
}

/** Renames a memory file, through folder handles in a Bot scope. */
async function commitRename(
  scopeDir: string,
  from: string,
  to: string,
  options?: CommitRenameOptions,
): Promise<boolean> {
  const commit = botFolderCommit(scopeDir);
  if (commit === null) {
    const maxRetries = options?.maxRetries ?? MEMORY_RENAME_MAX_RETRIES;
    for (let attempt = 0; ; attempt += 1) {
      if (
        options?.beforeAttempt !== undefined &&
        (await options.beforeAttempt(attempt)) === false
      ) {
        return false;
      }
      try {
        await rename(from, to);
        return true;
      } catch (error) {
        if (attempt >= maxRetries || !isTransientMemoryRenameError(error)) {
          throw error;
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, MEMORY_RENAME_RETRY_STEP_MS * (attempt + 1));
        });
      }
    }
  }
  if (
    options?.beforeAttempt !== undefined &&
    (await options.beforeAttempt(0)) === false
  ) {
    return false;
  }
  await commitThroughFolderHandles(commit, 'rename', from, to);
  return true;
}

/** Hard links a memory file, through folder handles in a Bot scope. */
async function commitLink(
  scopeDir: string,
  from: string,
  to: string,
): Promise<void> {
  const commit = botFolderCommit(scopeDir);
  if (commit === null) await link(from, to);
  else await commitThroughFolderHandles(commit, 'link', from, to);
}

/** Removes a memory file, through folder handles in a Bot scope. */
async function commitUnlink(scopeDir: string, path: string): Promise<void> {
  const commit = botFolderCommit(scopeDir);
  if (commit === null) await unlink(path);
  else await commitThroughFolderHandles(commit, 'unlink', path);
}

export interface RenameMemoryEntryOptions {
  /**
   * Revalidated immediately before every rename attempt (including after
   * transient retry backoff). Throw to abort the rename and propagate the
   * error (for example a revision conflict, lock loss, or containment error).
   */
  beforeAttempt?: (attempt: number) => Promise<void>;
  /** Maximum transient retry count; defaults to `MEMORY_RENAME_MAX_RETRIES`. */
  maxRetries?: number;
}

/**
 * Renames a memory file whose names the caller checked are contained, under
 * the scope lock, replacing an existing target as rename does. In a Bot
 * scope it runs through checked folder handles (see
 * {@link registeredBotMemoryFolderCommit}).
 */
export async function renameMemoryEntry(
  scopeDir: string,
  from: string,
  to: string,
  options?: RenameMemoryEntryOptions,
): Promise<void> {
  await commitRename(scopeDir, from, to, options);
}

/**
 * A sibling temp file for a write into `directory`: a dot entry every reader
 * ignores, whose name does not grow with the target's. Only writers holding
 * the scope lock create these, so one found under the lock was left by a
 * writer that died (see {@link sweepAbandonedMemoryWrites}).
 */
function memoryWriteTempPath(directory: string): string {
  return join(directory, `${WRITE_TEMP_PREFIX}${randomUUID()}.tmp`);
}

/**
 * A sibling temp file for a writer that does not hold the scope lock. Its
 * name is one {@link sweepAbandonedMemoryWrites} never matches, so a locked
 * write that runs meanwhile cannot remove it before the rename.
 */
function unlockedMemoryWriteTempPath(directory: string): string {
  return join(directory, `${UNLOCKED_TEMP_PREFIX}${randomUUID()}.tmp`);
}

async function removeMemoryWriteTemp(
  scopeDir: string,
  path: string,
): Promise<void> {
  try {
    await assertMemoryAccessContained(scopeDir, path);
    await commitUnlink(scopeDir, path);
  } catch {
    // A later sweep under the scope lock can remove an abandoned temp file.
  }
}

/** The scope's folders a write may leave a temp file in, the scope first. */
const WRITE_FOLDERS = [
  '',
  'inbox',
  join('inbox', '.consolidated'),
  'imported',
  join('imported', '.consolidated'),
  'topics',
];

/**
 * Removes the temp files of writes that never finished: a writer that died
 * between writing its temp file and renaming it leaves one behind. Call it
 * holding the scope lock, so no live writer's temp file can be among them.
 * A name a move retired (see {@link retireName}) goes only while another
 * name holds its file; alone, it may hold an editor's save, and stays.
 * Folders that are links, or under one, are left alone.
 */
export async function sweepAbandonedMemoryWrites(
  scopeDir: string,
): Promise<void> {
  for (const folder of WRITE_FOLDERS) {
    const directory = join(scopeDir, folder);
    if (!(await isMemoryPathContained(scopeDir, directory))) continue;
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) {
        continue;
      }
      throw error;
    }
    for (const name of names.filter(
      (entry) =>
        WRITE_TEMP_PATTERN.test(entry) || RETIRE_TEMP_PATTERN.test(entry),
    )) {
      const path = join(directory, name);
      const info = await lstat(path).catch(() => null);
      if (info === null || info.isDirectory()) continue;
      if (RETIRE_TEMP_PATTERN.test(name) && info.nlink < 2) continue;
      await assertMemoryScopeLockHeld();
      await assertMemoryWriteAdmitted();
      await removeMemoryWriteTemp(scopeDir, path);
    }
  }
}

/**
 * Replaces a memory file in `scopeDir` owner-only through a sibling temp
 * file and rename, refusing a directory that is a link or under one (see
 * {@link assertMemoryPathContained}); a link at `filePath` itself is
 * replaced, never followed, except in a Bot scope, which refuses it (see
 * {@link assertMemoryAccessContained}). With `times`, the replacement keeps them: they
 * are set on the temp file before the rename, so the target never holds the
 * new bytes with a new modification time, even after a crash. The temp file
 * is a dot entry whose name does not grow with the target's, so a target
 * near the file name length limit can still be replaced.
 *
 * Unconditional replacement: retries transient rename errors (`EPERM`,
 * `EACCES`, `EBUSY`) without checking prior target bytes. Restrict to
 * intentionally unconditional writes (for example derived caches or internal
 * state files); callers with content or absence preconditions must use
 * {@link replaceMemoryFileIfUnchanged}, {@link writeNewMemoryFile}, or
 * {@link writeMemoryFileDurably} with `{ replace: false }`.
 */
export async function writeMemoryFileAtomically(
  scopeDir: string,
  filePath: string,
  content: string | Buffer,
  times?: MemoryFileTimes,
): Promise<void> {
  await replaceThroughTempFile(scopeDir, filePath, content, times);
}

/**
 * {@link writeMemoryFileAtomically} for a writer that may run without the
 * scope lock: the temp file carries a name the abandoned-write sweep of a
 * locked writer leaves alone, so that sweep cannot remove it before the
 * rename. The same containment checks apply. A temp file left by a crash is
 * not swept.
 */
export async function writeMemoryFileAtomicallyUnlocked(
  scopeDir: string,
  filePath: string,
  content: string | Buffer,
): Promise<void> {
  await replaceThroughTempFile(
    scopeDir,
    filePath,
    content,
    undefined,
    undefined,
    true,
  );
}

/**
 * {@link writeMemoryFileAtomically} while `unchanged` still holds right
 * before the rename; false, with nothing replaced, once it does not. The
 * scope lock keeps the app's writers out, not another editor: checked last,
 * a save that editor makes while the caller decided what to write is kept.
 */
export function replaceMemoryFileIfUnchanged(
  scopeDir: string,
  filePath: string,
  content: string | Buffer,
  unchanged: () => Promise<boolean>,
  times?: MemoryFileTimes,
): Promise<boolean> {
  return replaceThroughTempFile(scopeDir, filePath, content, times, unchanged);
}

async function replaceThroughTempFile(
  scopeDir: string,
  filePath: string,
  content: string | Buffer,
  times?: MemoryFileTimes,
  unchanged?: () => Promise<boolean>,
  unlocked = false,
): Promise<boolean> {
  const directory = dirname(filePath);
  assertBotMemoryCommitAvailable(scopeDir, filePath);
  await assertMemoryAccessContained(scopeDir, filePath);
  await ensureOwnerOnlyMemoryDir(scopeDir, directory);
  const temporaryPath = unlocked
    ? unlockedMemoryWriteTempPath(directory)
    : memoryWriteTempPath(directory);
  try {
    await assertMemoryAccessContained(scopeDir, temporaryPath);
    await assertMemoryWriteAdmitted();
    await writeFile(temporaryPath, content, {
      encoding: 'utf8',
      flag: 'wx',
      mode: MEMORY_FILE_MODE,
    });
    if (times) {
      await assertMemoryAccessContained(scopeDir, temporaryPath);
      await assertMemoryWriteAdmitted();
      await utimes(temporaryPath, times.atime, times.mtime);
    }
    const renamed = await commitRename(scopeDir, temporaryPath, filePath, {
      beforeAttempt: async () => {
        await assertMemoryPathContained(scopeDir, directory);
        await assertMemoryScopeLockHeld();
        if (unchanged !== undefined && !(await unchanged())) {
          return false;
        }
        await assertMemoryAccessContained(scopeDir, temporaryPath);
        await assertMemoryAccessContained(scopeDir, filePath);
        await assertMemoryWriteAdmitted();
        return true;
      },
    });
    if (!renamed) {
      await removeMemoryWriteTemp(scopeDir, temporaryPath);
      return false;
    }
    return true;
  } catch (error) {
    await removeMemoryWriteTemp(scopeDir, temporaryPath);
    throw error;
  }
}

/**
 * Memory files are `.md` exactly; the check is case-sensitive everywhere
 * (listing, consolidation input, pending-note counts) so a `NOTE.MD` is
 * consistently ignored rather than counted in one place and skipped in
 * another. Dot entries (`.lock/`, `.sync/`, temp and editor files) are never
 * memory.
 */
export function isMemoryMarkdownFileName(name: string): boolean {
  return name.endsWith('.md') && !name.startsWith('.');
}

const HARD_LINK_UNSUPPORTED = ['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS', 'EMLINK'];

function hardLinksUnsupported(error: unknown): boolean {
  return (
    !isNodeError(error, 'EEXIST') &&
    HARD_LINK_UNSUPPORTED.some((code) => isNodeError(error, code))
  );
}

/** A create-only write or move whose destination name is taken. */
class MemoryFileExistsError extends Error {
  readonly code = 'EEXIST';

  constructor(readonly path: string) {
    super(`${path} already exists`);
    this.name = 'MemoryFileExistsError';
  }
}

async function assertAbsent(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return;
    throw error;
  }
  throw new MemoryFileExistsError(path);
}

/**
 * Gives the complete file at `temporary` the name `destination`, which must
 * not exist yet; the temp file's name is gone afterwards. A hard link
 * publishes it atomically and never replaces anything. Without hard links no
 * portable rename refuses an existing target, so the name is checked free
 * and then renamed onto: only a writer outside the scope lock (an older
 * build, the user) creating that exact name in between could be replaced.
 * Either way a crash leaves the destination absent or complete, never cut
 * short. Callers have checked containment and the scope lock.
 */
async function publishWithoutReplacing(
  scopeDir: string,
  temporary: string,
  destination: string,
  tryLink: boolean,
): Promise<void> {
  if (tryLink) {
    try {
      await assertMemoryAccessContained(scopeDir, temporary);
      await assertMemoryAccessContained(scopeDir, destination);
      await assertMemoryWriteAdmitted();
      await commitLink(scopeDir, temporary, destination);
      // Published: a temp name left behind is swept as an abandoned write.
      await removeMemoryWriteTemp(scopeDir, temporary);
      return;
    } catch (error) {
      if (isNodeError(error, 'EEXIST')) {
        throw new MemoryFileExistsError(destination);
      }
      if (!hardLinksUnsupported(error)) throw error;
    }
  }
  await commitRename(scopeDir, temporary, destination, {
    beforeAttempt: async () => {
      await assertMemoryPathContained(scopeDir, dirname(destination));
      await assertMemoryScopeLockHeld();
      await assertAbsent(destination);
      await assertMemoryAccessContained(scopeDir, temporary);
      await assertMemoryAccessContained(scopeDir, destination);
      await assertMemoryWriteAdmitted();
    },
  });
}

/**
 * Creates a memory file in `scopeDir` owner-only, whole or not at all,
 * rejecting with {@link MemoryFileExistsError} when `filePath` is taken. The
 * bytes go to a sibling temp file first, so a crash part way never leaves a
 * file cut short under the new name.
 */
export async function writeNewMemoryFile(
  scopeDir: string,
  filePath: string,
  content: string,
): Promise<void> {
  const directory = dirname(filePath);
  assertBotMemoryCommitAvailable(scopeDir, filePath);
  await assertMemoryPathContained(scopeDir, directory);
  await assertMemoryAccessContained(scopeDir, filePath);
  const temporaryPath = memoryWriteTempPath(directory);
  try {
    await assertMemoryAccessContained(scopeDir, temporaryPath);
    await assertMemoryWriteAdmitted();
    await writeFile(temporaryPath, content, {
      encoding: 'utf8',
      flag: 'wx',
      mode: MEMORY_FILE_MODE,
    });
    await assertMemoryPathContained(scopeDir, directory);
    await assertMemoryScopeLockHeld();
    await publishWithoutReplacing(scopeDir, temporaryPath, filePath, true);
  } catch (error) {
    await removeMemoryWriteTemp(scopeDir, temporaryPath);
    throw error;
  }
}

/**
 * {@link writeNewMemoryFile}, or with `replace` {@link writeMemoryFileAtomically},
 * for a file that must survive a crash before the caller drops the only other
 * copy of its content: the bytes and the name are flushed to disk before it
 * resolves. A taken name rejects with EEXIST unless `replace` is set.
 * Callers with content preconditions on a replacement must use
 * {@link replaceMemoryFileDurablyIfUnchanged} instead of `{ replace: true }`.
 */
export async function writeMemoryFileDurably(
  scopeDir: string,
  filePath: string,
  content: string | Buffer,
  options: { replace: boolean; times?: MemoryFileTimes },
): Promise<void> {
  await writeThroughDurableTempFile(scopeDir, filePath, content, options);
}

/**
 * {@link writeMemoryFileDurably} with `replace: true` while `unchanged` still
 * holds immediately before each rename attempt; false, with nothing replaced
 * and the temp file removed, once it does not.
 */
export function replaceMemoryFileDurablyIfUnchanged(
  scopeDir: string,
  filePath: string,
  content: string | Buffer,
  unchanged: () => Promise<boolean>,
  times?: MemoryFileTimes,
): Promise<boolean> {
  return writeThroughDurableTempFile(scopeDir, filePath, content, {
    replace: true,
    times,
    unchanged,
  });
}

async function writeThroughDurableTempFile(
  scopeDir: string,
  filePath: string,
  content: string | Buffer,
  options: {
    replace: boolean;
    times?: MemoryFileTimes;
    unchanged?: () => Promise<boolean>;
  },
): Promise<boolean> {
  const directory = dirname(filePath);
  assertBotMemoryCommitAvailable(scopeDir, filePath);
  await assertMemoryAccessContained(scopeDir, filePath);
  await ensureOwnerOnlyMemoryDir(scopeDir, directory);
  const temporaryPath = memoryWriteTempPath(directory);
  try {
    await assertMemoryAccessContained(scopeDir, temporaryPath);
    await assertMemoryWriteAdmitted();
    const handle = await open(temporaryPath, 'wx', MEMORY_FILE_MODE);
    try {
      await assertMemoryWriteAdmitted();
      await handle.writeFile(content, 'utf8');
      if (options.times) {
        await assertMemoryWriteAdmitted();
        await handle.utimes(options.times.atime, options.times.mtime);
      }
      await assertMemoryWriteAdmitted();
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (options.replace) {
      const renamed = await commitRename(scopeDir, temporaryPath, filePath, {
        beforeAttempt: async () => {
          await assertMemoryPathContained(scopeDir, directory);
          await assertMemoryScopeLockHeld();
          if (options.unchanged !== undefined && !(await options.unchanged())) {
            return false;
          }
          await assertMemoryAccessContained(scopeDir, temporaryPath);
          await assertMemoryAccessContained(scopeDir, filePath);
          await assertMemoryWriteAdmitted();
          return true;
        },
      });
      if (!renamed) {
        await removeMemoryWriteTemp(scopeDir, temporaryPath);
        return false;
      }
    } else {
      await assertMemoryPathContained(scopeDir, directory);
      await assertMemoryScopeLockHeld();
      await publishWithoutReplacing(scopeDir, temporaryPath, filePath, true);
    }
  } catch (error) {
    await removeMemoryWriteTemp(scopeDir, temporaryPath);
    throw error;
  }
  await assertMemoryAccessContained(scopeDir, directory);
  await flushDirectory(directory);
  return true;
}

/** A move whose source changed after it was linked: nothing was moved. */
class MemoryFileChangedError extends Error {
  readonly code = 'ECHANGED';

  constructor(readonly path: string) {
    super(`${path} changed while it was moved`);
    this.name = 'MemoryFileChangedError';
  }
}

interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

async function identityOf(path: string): Promise<FileIdentity | null> {
  try {
    const info = await lstat(path, { bigint: true });
    return info.isFile() ? { dev: info.dev, ino: info.ino } : null;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw error;
  }
}

function sameIdentity(
  left: FileIdentity | null,
  right: FileIdentity | null,
): boolean {
  return (
    left !== null &&
    right !== null &&
    left.dev === right.dev &&
    left.ino === right.ino
  );
}

/**
 * Whether two names reach one directory entry, as two spellings of a name
 * do where the file system folds letter case or normalization: one file
 * whose directory lists at most one of the names. Two hard links list both.
 */
async function isOneEntry(left: string, right: string): Promise<boolean> {
  if (dirname(left) !== dirname(right)) return false;
  if (!sameIdentity(await identityOf(left), await identityOf(right))) {
    return false;
  }
  const names = await readdir(dirname(left));
  return !(names.includes(basename(left)) && names.includes(basename(right)));
}

const RETIRE_TEMP_PREFIX = '.memory-retire-';

async function restoreRetiredName(
  scopeDir: string,
  retired: string,
  path: string,
): Promise<void> {
  try {
    await publishWithoutReplacing(scopeDir, retired, path, true);
  } catch (error) {
    if (!isTransientMemoryRenameError(error)) throw error;
    // `commitLink` does not treat EACCES/EBUSY as hard-links-unsupported; fall
    // back to the absent-rechecked retrying rename path to restore `path`.
    await publishWithoutReplacing(scopeDir, retired, path, false);
  }
}

/**
 * Takes `path`'s name away from whatever file holds it now, atomically, and
 * removes that file only when `moved` says it is the file the caller moved
 * elsewhere. Any other file, one an editor saved there since, gets its name
 * back. `moved(path)` is checked immediately before every rename attempt so a
 * retry after transient backoff never hides a newer file under a retired temp
 * name, and is checked again on the retired path after the rename so a name
 * never loses a file nobody verified. A crash in between leaves the retired
 * name, a dot entry no reader or sweep touches, with the bytes it holds.
 */
async function retireName(
  scopeDir: string,
  path: string,
  moved: (candidate: string) => Promise<boolean>,
): Promise<'retired' | 'gone' | 'kept'> {
  const retired = join(
    dirname(path),
    `${RETIRE_TEMP_PREFIX}${randomUUID()}.tmp`,
  );
  let renamed = false;
  try {
    renamed = await commitRename(scopeDir, path, retired, {
      beforeAttempt: async () => {
        await assertMemoryScopeLockHeld();
        await assertMemoryAccessContained(scopeDir, path);
        await assertMemoryAccessContained(scopeDir, retired);
        await assertMemoryWriteAdmitted();
        // Verify `path` still holds the moved file (and any caller guard such
        // as `expectedBytes` and destination ownership) before renaming it
        // aside, so retry backoff never moves a newer external save to a
        // hidden `.memory-retire-*.tmp` entry.
        if (!(await moved(path))) {
          return false;
        }
        return true;
      },
    });
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return 'gone';
    throw error;
  }
  if (!renamed) {
    return (await identityOf(path)) === null ? 'gone' : 'kept';
  }
  let shouldUnlink = false;
  try {
    shouldUnlink = await moved(retired);
  } catch (error) {
    await restoreRetiredName(scopeDir, retired, path).catch(() => undefined);
    throw error;
  }
  if (shouldUnlink) {
    try {
      await assertMemoryAccessContained(scopeDir, retired);
      await assertMemoryWriteAdmitted();
      await commitUnlink(scopeDir, retired);
    } catch (error) {
      // Restore the original name before propagating so callers that roll back
      // the destination never leave the file stranded under `.memory-retire-*.tmp`.
      await restoreRetiredName(scopeDir, retired, path).catch(() => undefined);
      throw error;
    }
    return 'retired';
  }
  try {
    await restoreRetiredName(scopeDir, retired, path);
  } catch (error) {
    if (!isNodeError(error, 'EEXIST')) throw error;
    // A later save took the name meanwhile and supersedes this one, as an
    // editor's own save replacing it would.
    await assertMemoryAccessContained(scopeDir, retired);
    await assertMemoryWriteAdmitted();
    await commitUnlink(scopeDir, retired);
  }
  return 'kept';
}

/** The bytes at `path`, or null when there is no file. */
export async function readMemoryFileBytes(
  path: string,
  scopeDir = botMemoryScopeForPath(path) ?? dirname(path),
  dataDir?: string,
): Promise<Buffer | null> {
  try {
    const handle = await openContainedMemoryFile(scopeDir, path, dataDir);
    try {
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) {
      return null;
    }
    throw error;
  }
}

// `fatal` rejects bytes that are not UTF-8 instead of replacing them with
// U+FFFD; `ignoreBOM` keeps a leading BOM as a character, as decoding the
// buffer itself does, so the text is the bytes' own decoding and nothing else.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * A memory file as it is on disk. Only `bytes` identifies it: decoding
 * replaces every byte that is not UTF-8 with U+FFFD, so two files can decode
 * alike and the text can never prove a file unchanged. `text` is null for
 * bytes that are not UTF-8 text, which memory sync cannot carry at all.
 */
export interface MemoryFileContent {
  bytes: Buffer;
  text: string | null;
}

/** The file at `path` as {@link MemoryFileContent}; null without a file. */
export async function readMemoryFile(
  path: string,
  scopeDir?: string,
  dataDir?: string,
): Promise<MemoryFileContent | null> {
  const bytes = await readMemoryFileBytes(path, scopeDir, dataDir);
  if (bytes === null) return null;
  try {
    return { bytes, text: UTF8.decode(bytes) };
  } catch {
    return { bytes, text: null };
  }
}

/**
 * Text a destructive memory write can faithfully snapshot and compare.
 * Refuse a lossy decode before repair or rollback can replace original bytes.
 */
export async function readMemoryText(
  path: string,
  scopeDir?: string,
  dataDir?: string,
): Promise<string | null> {
  const content = await readMemoryFile(path, scopeDir, dataDir);
  if (content !== null && content.text === null) {
    throw new Error('Memory file is not UTF-8 text');
  }
  return content?.text ?? null;
}

/** Whether two reads of a memory file found the same file, by its bytes. */
export function sameMemoryFileContent(
  left: MemoryFileContent | null,
  right: MemoryFileContent | null,
): boolean {
  if (left === null || right === null) return left === right;
  return left.bytes.equals(right.bytes);
}

/** Whether `path` names the very file a move published under its new name. */
type HoldsMovedFile = (path: string) => Promise<boolean>;

/**
 * Gives the file `source` names the name `destination`, which must be free,
 * and tells that file apart from any other afterwards.
 *
 * The file is linked under a private name first, and its identity is read
 * there: that name is one only this move knows, so the identity is the file
 * the move took, never a save someone made under a public name since. The
 * destination is then published from that private link, so the new name
 * only ever holds that same file. An identity read back from the
 * destination after publishing it would be whatever is there now, which an
 * editor's save can be, and a cleanup bound to it would remove that save.
 *
 * Rejects with EEXIST once the destination is taken, unless it already is
 * that very file, as a crash between linking and retiring leaves it.
 */
async function linkMovedFile(
  scopeDir: string,
  source: string,
  destination: string,
): Promise<HoldsMovedFile> {
  const staged = memoryWriteTempPath(dirname(destination));
  await assertMemoryAccessContained(scopeDir, source);
  await assertMemoryAccessContained(scopeDir, staged);
  await assertMemoryWriteAdmitted();
  await commitLink(scopeDir, source, staged);
  try {
    const moved = await identityOf(staged);
    const holds: HoldsMovedFile = async (path) =>
      sameIdentity(await identityOf(path), moved);
    try {
      await publishWithoutReplacing(scopeDir, staged, destination, true);
    } catch (error) {
      if (!isNodeError(error, 'EEXIST') || !(await holds(destination))) {
        throw error;
      }
    }
    return holds;
  } finally {
    await removeMemoryWriteTemp(scopeDir, staged);
  }
}

/**
 * {@link linkMovedFile} where hard links are unavailable: the file is
 * copied, and the copy is told apart by the bytes copied, read from the
 * temp file before it is published (see {@link copyWithoutReplacing}).
 */
async function copyMovedFile(
  scopeDir: string,
  source: string,
  destination: string,
  times: MemoryFileTimes | undefined,
): Promise<HoldsMovedFile> {
  const copied = await copyWithoutReplacing(
    scopeDir,
    source,
    destination,
    times,
  );
  return async (path) =>
    (await readMemoryFileBytes(path, scopeDir))?.equals(copied) === true;
}

/**
 * Moves a file in `scopeDir` to a name that must not exist yet. Unlike
 * rename, an existing destination (a note saved meanwhile under the same
 * name) is never replaced: the move rejects with EEXIST and changes nothing.
 * Node offers no rename that refuses an existing target (`renamex_np` with
 * `RENAME_EXCL`, `renameat2` with `RENAME_NOREPLACE`), so the file is hard
 * linked under the new name (see {@link linkMovedFile}) and the old name is
 * then retired only while it still names that file and the new name still
 * holds it (see {@link retireName}): an editor that saved over the source
 * in between keeps its save there, and the move rejects with ECHANGED; one
 * that took the destination keeps its save too, and the move rejects with
 * EEXIST. Either changes nothing, so the caller reads it and decides again,
 * and no save is removed for being under a name this move wrote. With
 * `expectedBytes`, the moved file must also still hold exactly those bytes,
 * the ones the caller read and decided on; raw bytes are the only content a
 * move can be held to, since text decoded from a file it cannot decode is
 * not the file (see {@link readMemoryFile}). Two spellings of one directory
 * entry, as a
 * case-insensitive file system has, are respelled by a rename, which
 * removes no file. A destination that already is the source, as a crash
 * between linking and retiring leaves it, only loses the old name. Where
 * hard links are unavailable the file is copied instead (see
 * {@link copyMovedFile}), which keeps `times`, the source's own by default.
 * A source that is a link, or either end under one, is refused (see
 * {@link assertMemoryPathContained}).
 */
export async function moveWithoutReplacing(
  scopeDir: string,
  source: string,
  destination: string,
  options: { times?: MemoryFileTimes; expectedBytes?: Buffer } = {},
): Promise<void> {
  assertBotMemoryCommitAvailable(scopeDir, source);
  await assertMemoryPathContained(scopeDir, source);
  await assertMemoryPathContained(scopeDir, dirname(destination));
  await assertMemoryAccessContained(scopeDir, destination);
  const expected = options.expectedBytes ?? null;
  const holdsExpected = async (path: string): Promise<boolean> =>
    expected === null ||
    (await readMemoryFileBytes(path, scopeDir))?.equals(expected) === true;
  if (await isOneEntry(source, destination)) {
    await commitRename(scopeDir, source, destination, {
      beforeAttempt: async () => {
        await assertMemoryPathContained(scopeDir, source);
        await assertMemoryPathContained(scopeDir, dirname(destination));
        if (!(await isOneEntry(source, destination))) {
          throw new MemoryFileChangedError(source);
        }
        if (!(await holdsExpected(source))) {
          throw new MemoryFileChangedError(source);
        }
        await assertMemoryScopeLockHeld();
        await assertMemoryAccessContained(scopeDir, source);
        await assertMemoryAccessContained(scopeDir, destination);
        await assertMemoryWriteAdmitted();
      },
    });
    return;
  }
  await assertMemoryScopeLockHeld();
  let holds: HoldsMovedFile;
  try {
    holds = await linkMovedFile(scopeDir, source, destination);
  } catch (error) {
    if (!hardLinksUnsupported(error)) throw error;
    holds = await copyMovedFile(scopeDir, source, destination, options.times);
  }
  // Set once the destination no longer holds the file moved: a save made
  // there takes the name, so the move keeps the source and removes nothing.
  let destinationTaken = false;
  let retired: Awaited<ReturnType<typeof retireName>>;
  try {
    retired = await retireName(scopeDir, source, async (path) => {
      if (!(await holds(path)) || !(await holdsExpected(path))) return false;
      destinationTaken = !(await holds(destination));
      return !destinationTaken;
    });
  } catch (error) {
    // Leave a visible copy: remove `destination` only while `source` itself
    // still holds the moved file, rechecked before every retry attempt and
    // after retirement so an external edit replacing `source` during cleanup
    // backoff never deletes the last visible copy of the moved note.
    await retireName(
      scopeDir,
      destination,
      async (candidate) =>
        (await holds(candidate)) && (await holds(source).catch(() => false)),
    ).catch(() => undefined);
    throw error;
  }
  if (retired === 'retired') return;
  if (retired === 'gone') {
    // The old name went while the file moved: the destination holds it, the
    // only copy left, so it stays. Otherwise nothing of it is left to keep.
    if (await holds(destination)) return;
    throw new MemoryFileChangedError(source);
  }
  if (destinationTaken) throw new MemoryFileExistsError(destination);
  await retireName(scopeDir, destination, holds);
  throw new MemoryFileChangedError(source);
}

/** Copies `source` under `destination` without replacing; the bytes copied. */
async function copyWithoutReplacing(
  scopeDir: string,
  source: string,
  destination: string,
  times: MemoryFileTimes | undefined,
): Promise<Buffer> {
  const directory = dirname(destination);
  const temporaryPath = memoryWriteTempPath(directory);
  try {
    const kept = times ?? (await lstat(source));
    const copied = await readMemoryFileBytes(source, scopeDir);
    if (copied === null) throw new MemoryFileChangedError(source);
    await assertMemoryAccessContained(scopeDir, temporaryPath);
    await assertMemoryWriteAdmitted();
    await writeFile(temporaryPath, copied, {
      flag: 'wx',
      mode: MEMORY_FILE_MODE,
    });
    await assertMemoryAccessContained(scopeDir, temporaryPath);
    await assertMemoryWriteAdmitted();
    await utimes(temporaryPath, kept.atime, kept.mtime);
    await assertMemoryPathContained(scopeDir, directory);
    await assertMemoryScopeLockHeld();
    await publishWithoutReplacing(scopeDir, temporaryPath, destination, false);
    return copied;
  } catch (error) {
    await removeMemoryWriteTemp(scopeDir, temporaryPath);
    throw error;
  }
}
