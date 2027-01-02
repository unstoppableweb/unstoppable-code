import * as path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isErrnoException } from './type-guards';

export function isPathInside(parentDir: string, childPath: string): boolean {
  const relative = path.relative(
    path.resolve(parentDir),
    path.resolve(childPath),
  );
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/;

const windowsSpelling = (value: string): string =>
  value.replace(/\//g, '\\').toLowerCase();

export function pathTailInFolder(
  folder: string,
  filePath: string,
): string | null {
  const windows = WINDOWS_PATH.test(folder);
  const head = filePath.slice(0, folder.length);
  const tail = filePath.slice(folder.length);
  const inFolder = windows
    ? windowsSpelling(head) === windowsSpelling(folder) &&
      (tail === '' || /^[\\/]/.test(tail))
    : head === folder && (tail === '' || tail.startsWith('/'));
  if (!inFolder) return null;
  let depth = 0;
  for (const segment of tail.split(/[\\/]/)) {
    if (segment === '..') depth -= 1;
    else if (segment !== '' && segment !== '.') depth += 1;
    if (depth < 0) return null;
  }
  return tail;
}

export function filePathIdentity(filePath: string): string {
  return WINDOWS_PATH.test(filePath)
    ? path.win32.normalize(filePath).toLowerCase()
    : filePath;
}

const NO_FOLLOW_FLAG: number =
  'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
const NON_BLOCK_FLAG: number =
  'O_NONBLOCK' in fsConstants ? fsConstants.O_NONBLOCK : 0;

export type ContainedPathRefusal =
  | 'outside-root'
  | 'root-not-directory'
  | 'symbolic-link'
  | 'not-a-file';

export class ContainedPathRefusedError extends Error {
  readonly reason: ContainedPathRefusal;

  constructor(reason: ContainedPathRefusal) {
    super(`Path refused: ${reason}`);
    this.name = 'ContainedPathRefusedError';
    this.reason = reason;
  }
}

export async function resolveContainedRealPath(
  root: string,
  candidate: string,
): Promise<string> {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  if (!isPathInside(resolvedRoot, resolvedCandidate)) {
    throw new ContainedPathRefusedError('outside-root');
  }
  const rootInfo = await lstat(resolvedRoot);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new ContainedPathRefusedError('root-not-directory');
  }
  const suffix = path.relative(resolvedRoot, resolvedCandidate);
  let current = resolvedRoot;
  for (const component of suffix ? suffix.split(path.sep) : []) {
    current = path.join(current, component);
    if ((await lstat(current)).isSymbolicLink()) {
      throw new ContainedPathRefusedError('symbolic-link');
    }
  }
  if (!isPathInside(await realpath(resolvedRoot), await realpath(current))) {
    throw new ContainedPathRefusedError('outside-root');
  }
  return resolvedCandidate;
}

export async function resolveRealPathInside(
  root: string,
  candidate: string,
): Promise<string> {
  const resolvedCandidate = path.resolve(candidate);
  if (!isEntryInside(path.resolve(root), resolvedCandidate)) {
    throw new ContainedPathRefusedError('outside-root');
  }
  if (!isEntryInside(await realpath(root), await realpath(resolvedCandidate))) {
    throw new ContainedPathRefusedError('outside-root');
  }
  return resolvedCandidate;
}

export function isMissingPathError(error: unknown): boolean {
  return isErrnoException(error) && error.code === 'ENOENT';
}

export async function realPathOrMissing(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch (error) {
    const folder = path.dirname(file);
    if (!isMissingPathError(error) || folder === file) throw error;
    if (path.basename(file) === '..') throw error;
    const entry = await lstat(file).catch((reason: unknown) => {
      if (isMissingPathError(reason)) return null;
      throw reason;
    });
    if (entry !== null) throw error;
    return path.join(await realPathOrMissing(folder), path.basename(file));
  }
}

function isEntryInside(parentDir: string, childPath: string): boolean {
  const relative = path.relative(parentDir, childPath);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

const REPLACED_FILE_OPEN_ATTEMPTS = 5;

export async function withContainedFile<T>(
  root: string,
  candidate: string,
  read: (handle: FileHandle) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const handle = await openContainedFile(root, candidate);
    if (handle === 'replaced') {
      if (attempt < REPLACED_FILE_OPEN_ATTEMPTS) continue;
      throw new ContainedPathRefusedError('symbolic-link');
    }
    try {
      return await read(handle);
    } finally {
      await handle.close();
    }
  }
}

async function openContainedFile(
  root: string,
  candidate: string,
): Promise<FileHandle | 'replaced'> {
  const filePath = await resolveContainedRealPath(root, candidate);
  if (!(await lstat(filePath)).isFile()) {
    throw new ContainedPathRefusedError('not-a-file');
  }
  let handle: FileHandle;
  try {
    handle = await open(
      filePath,
      fsConstants.O_RDONLY | NO_FOLLOW_FLAG | NON_BLOCK_FLAG,
    );
  } catch (error) {
    if (isLinkLoopError(error)) {
      throw new ContainedPathRefusedError('symbolic-link');
    }
    throw error;
  }
  let accepted = false;
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new ContainedPathRefusedError('not-a-file');
    await resolveContainedRealPath(root, filePath);
    const reached = await lstat(filePath);
    if (opened.dev !== reached.dev || opened.ino !== reached.ino) {
      return 'replaced';
    }
    accepted = true;
    return handle;
  } finally {
    if (!accepted) await handle.close();
  }
}

export function readContainedFile(
  root: string,
  candidate: string,
): Promise<string> {
  return withContainedFile(root, candidate, (handle) =>
    handle.readFile('utf8'),
  );
}

function isLinkLoopError(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ELOOP' || error.code === 'EMLINK')
  );
}
