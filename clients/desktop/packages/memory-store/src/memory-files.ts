import { AsyncLocalStorage } from 'node:async_hooks';
import type { BigIntStats, Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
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
  const targetPath = isAbsolute(target) ? target : `${parent}${sep}${target}`;
  return realpath(targetPath);
}

export async function ensureOwnerOnlyDir(
  directory: string,
  options?: {
    trustedScopeRoot?: string;
    beforeMutation?: () => Promise<void>;
  },
): Promise<void> {
  const botScopeDir = botMemoryScopeForPath(directory);
  const scopeDir = botScopeDir ?? directory;
  const beforeMutation = options?.beforeMutation;
  await assertMemoryAccessContained(scopeDir, directory);
  if (beforeMutation) await beforeMutation();
  await assertMemoryWriteAdmitted();
  const hasPosixModes = hostOperatingSystem() !== 'win32';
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

export class MemoryPathNotContainedError extends Error {
  constructor(readonly linkedPath: string) {
    super(`${linkedPath} is a link or leads outside its memory folder`);
    this.name = 'MemoryPathNotContainedError';
  }
}

export class MemoryFolderCommitUnavailableError extends Error {
  readonly code = 'ERR_MEMORY_FOLDER_COMMIT_UNAVAILABLE';

  constructor(readonly path: string) {
    super(`${path} cannot be changed: Bot memory commits are unavailable`);
    this.name = 'MemoryFolderCommitUnavailableError';
  }
}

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

const MAX_LINK_HOPS = 40;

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

export async function assertMemoryPathContained(
  scopeDir: string,
  path: string,
): Promise<void> {
  await checkedMemoryPath(scopeDir, path, true);
}

export async function assertMemoryAccessContained(
  scopeDir: string,
  path: string,
  dataDir?: string,
): Promise<void> {
  await checkedMemoryPath(scopeDir, path, false, dataDir);
}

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

export async function ensureOwnerOnlyMemoryDir(
  scopeDir: string,
  directory: string,
): Promise<void> {
  await assertMemoryPathContained(scopeDir, directory);
  await ensureOwnerOnlyDir(directory, { trustedScopeRoot: scopeDir });
}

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

function botFolderCommit(scopeDir: string): BotMemoryFolderCommit | null {
  return isBotMemoryScopeDir(scopeDir)
    ? registeredBotMemoryFolderCommit()
    : null;
}

function assertBotMemoryCommitAvailable(scopeDir: string, path: string): void {
  if (botFolderCommit(scopeDir) === 'unavailable') {
    throw new MemoryFolderCommitUnavailableError(path);
  }
}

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
  beforeAttempt?: (attempt: number) => Promise<boolean | void>;
  maxRetries?: number;
}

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

async function commitLink(
  scopeDir: string,
  from: string,
  to: string,
): Promise<void> {
  const commit = botFolderCommit(scopeDir);
  if (commit === null) await link(from, to);
  else await commitThroughFolderHandles(commit, 'link', from, to);
}

async function commitUnlink(scopeDir: string, path: string): Promise<void> {
  const commit = botFolderCommit(scopeDir);
  if (commit === null) await unlink(path);
  else await commitThroughFolderHandles(commit, 'unlink', path);
}

export interface RenameMemoryEntryOptions {
  beforeAttempt?: (attempt: number) => Promise<void>;
  maxRetries?: number;
}

export async function renameMemoryEntry(
  scopeDir: string,
  from: string,
  to: string,
  options?: RenameMemoryEntryOptions,
): Promise<void> {
  await commitRename(scopeDir, from, to, options);
}

function memoryWriteTempPath(directory: string): string {
  return join(directory, `${WRITE_TEMP_PREFIX}${randomUUID()}.tmp`);
}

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
  } catch {}
}

const WRITE_FOLDERS = [
  '',
  'inbox',
  join('inbox', '.consolidated'),
  'imported',
  join('imported', '.consolidated'),
  'topics',
];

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

export async function writeMemoryFileAtomically(
  scopeDir: string,
  filePath: string,
  content: string | Buffer,
  times?: MemoryFileTimes,
): Promise<void> {
  await replaceThroughTempFile(scopeDir, filePath, content, times);
}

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

export async function writeMemoryFileDurably(
  scopeDir: string,
  filePath: string,
  content: string | Buffer,
  options: { replace: boolean; times?: MemoryFileTimes },
): Promise<void> {
  await writeThroughDurableTempFile(scopeDir, filePath, content, options);
}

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
    await publishWithoutReplacing(scopeDir, retired, path, false);
  }
}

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
      await restoreRetiredName(scopeDir, retired, path).catch(() => undefined);
      throw error;
    }
    return 'retired';
  }
  try {
    await restoreRetiredName(scopeDir, retired, path);
  } catch (error) {
    if (!isNodeError(error, 'EEXIST')) throw error;
    await assertMemoryAccessContained(scopeDir, retired);
    await assertMemoryWriteAdmitted();
    await commitUnlink(scopeDir, retired);
  }
  return 'kept';
}

export function undoNewMemoryFile(
  scopeDir: string,
  path: string,
  content: string,
): () => Promise<void> {
  const expected = createHash('sha256').update(content).digest('hex');
  return async () => {
    const result = await retireName(scopeDir, path, async (candidate) => {
      await assertMemoryPathContained(scopeDir, candidate);
      const bytes = await readMemoryFileBytes(candidate, scopeDir);
      return (
        bytes !== null &&
        createHash('sha256').update(bytes).digest('hex') === expected
      );
    });
    if (result === 'kept') throw new MemoryFileChangedError(path);
  };
}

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

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface MemoryFileContent {
  bytes: Buffer;
  text: string | null;
}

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

export function sameMemoryFileContent(
  left: MemoryFileContent | null,
  right: MemoryFileContent | null,
): boolean {
  if (left === null || right === null) return left === right;
  return left.bytes.equals(right.bytes);
}

type HoldsMovedFile = (path: string) => Promise<boolean>;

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
  let destinationTaken = false;
  let retired: Awaited<ReturnType<typeof retireName>>;
  try {
    retired = await retireName(scopeDir, source, async (path) => {
      if (!(await holds(path)) || !(await holdsExpected(path))) return false;
      destinationTaken = !(await holds(destination));
      return !destinationTaken;
    });
  } catch (error) {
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
    if (await holds(destination)) return;
    throw new MemoryFileChangedError(source);
  }
  if (destinationTaken) throw new MemoryFileExistsError(destination);
  await retireName(scopeDir, destination, holds);
  throw new MemoryFileChangedError(source);
}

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
