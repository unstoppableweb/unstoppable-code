import * as path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';

/**
 * Check whether `childPath` is inside (or equal to) `parentDir`.
 * Both paths are resolved and normalized before comparison.
 */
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

// Windows has no O_NOFOLLOW or O_NONBLOCK; there the component walk and the
// identity check below still refuse links and swaps.
const NO_FOLLOW_FLAG: number =
  'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
const NON_BLOCK_FLAG: number =
  'O_NONBLOCK' in fsConstants ? fsConstants.O_NONBLOCK : 0;

export type ContainedPathRefusal =
  | 'outside-root'
  | 'root-not-directory'
  | 'symbolic-link'
  | 'not-a-file';

/**
 * A refused contained-path access. The message carries only the reason code,
 * never the path or a link target, so callers can log it safely.
 */
export class ContainedPathRefusedError extends Error {
  readonly reason: ContainedPathRefusal;

  constructor(reason: ContainedPathRefusal) {
    super(`Path refused: ${reason}`);
    this.name = 'ContainedPathRefusedError';
    this.reason = reason;
  }
}

/**
 * Resolves `candidate` inside `root` without following a symbolic link (or a
 * Windows junction, which `lstat` reports as one) anywhere from `root` down to
 * the candidate itself, then confirms the real paths agree. A missing root or
 * component rejects with its ENOENT error so callers keep their not-found
 * handling.
 */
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
  // Real path against real path only, so case folding and junction or drive
  // aliasing resolve the same way on both sides.
  if (!isPathInside(await realpath(resolvedRoot), await realpath(current))) {
    throw new ContainedPathRefusedError('outside-root');
  }
  return resolvedCandidate;
}

/**
 * Resolves `candidate` inside `root` by real path alone: a link anywhere
 * below the root is followed, and the candidate passes only when its real
 * path is the root's or inside it. Returns the candidate as given, not its
 * target. A missing root or candidate rejects with its ENOENT error.
 */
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

/** Inside or equal, where an entry whose name starts with `..` is inside. */
function isEntryInside(parentDir: string, childPath: string): boolean {
  const relative = path.relative(parentDir, childPath);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/**
 * Opens a regular file inside `root` through {@link resolveContainedRealPath}.
 * The open refuses a final symbolic link where the platform supports it.
 * Containment is then checked again with the file held open: the walk must
 * still pass, and the file it reaches must be the one opened. A parent swapped
 * for a link before the open sends the open outside the root, so the held file
 * no longer matches the file inside it.
 */
export async function withContainedFile<T>(
  root: string,
  candidate: string,
  read: (handle: FileHandle) => Promise<T>,
): Promise<T> {
  const filePath = await resolveContainedRealPath(root, candidate);
  if (!(await lstat(filePath)).isFile()) {
    throw new ContainedPathRefusedError('not-a-file');
  }
  let handle;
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
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new ContainedPathRefusedError('not-a-file');
    await resolveContainedRealPath(root, filePath);
    const reached = await lstat(filePath);
    if (opened.dev !== reached.dev || opened.ino !== reached.ino) {
      throw new ContainedPathRefusedError('symbolic-link');
    }
    return await read(handle);
  } finally {
    await handle.close();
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
