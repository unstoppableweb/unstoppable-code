import { dirname, join, resolve } from 'node:path';
import type { WorkerGitRecordFiles } from './recorded-worker-git-hosts';

const GITDIR_LINE = /^gitdir:\s*(.+?)\s*$/m;

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

// A HEAD as Git's discovery accepts it: a symbolic ref under refs/ or an
// object name.
const GIT_HEAD = /^(?:ref: refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})\s*$/;

/**
 * Whether `path` is itself a Git directory, as Git's discovery checks for a
 * bare repository: an `objects` and a `refs` folder and a valid `HEAD`.
 */
async function isGitDirectory(
  path: string,
  files: Pick<WorkerGitRecordFiles, 'stat' | 'readText'>,
): Promise<boolean> {
  try {
    const [objects, refs] = await Promise.all([
      files.stat(join(path, 'objects')),
      files.stat(join(path, 'refs')),
    ]);
    return (
      objects.isDirectory() &&
      refs.isDirectory() &&
      GIT_HEAD.test(await files.readText(join(path, 'HEAD')))
    );
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/**
 * The Git directory of the nearest repository at or above `start`, in Git's
 * discovery order at each folder: its `.git` directory, the directory its
 * `.git` file names, or the folder itself when it is a bare repository.
 */
async function nearestGitDirectory(
  start: string,
  files: Pick<WorkerGitRecordFiles, 'stat' | 'readText'>,
): Promise<string> {
  for (let top = start; ; top = dirname(top)) {
    const dotGit = join(top, '.git');
    let kind: Awaited<ReturnType<WorkerGitRecordFiles['stat']>> | undefined;
    try {
      kind = await files.stat(dotGit);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    if (kind?.isDirectory()) return dotGit;
    if (kind?.isFile()) {
      const named = GITDIR_LINE.exec(await files.readText(dotGit))?.[1];
      if (named === undefined)
        throw new Error('The .git file names no Git directory.');
      return resolve(top, named);
    }
    if (kind !== undefined)
      throw new Error('The .git entry is not a file or folder.');
    if (await isGitDirectory(top, files)) return top;
    if (dirname(top) === top)
      throw new Error('No Git repository is at or above the location.');
  }
}

/**
 * The resolved Git common directory of the repository at `repository`, a
 * recorded location that may be a folder inside it: the nearest repository
 * at or above its real path, as Git discovers it, then its `.git` directory,
 * the directory a linked checkout's `.git` file names, or a bare repository
 * itself, followed through `commondir`. Every checkout of one repository
 * resolves to the same path. Reads files only, never runs Git, so Git's
 * discovery limits (`GIT_CEILING_DIRECTORIES`, `GIT_DIR`, filesystem
 * boundaries) don't apply; no repository up to the filesystem root, or any
 * other layout, rejects.
 */
export async function gitCommonDirKey(
  repository: string,
  files: Pick<WorkerGitRecordFiles, 'stat' | 'readText' | 'realpath'>,
): Promise<string> {
  const gitDir = await nearestGitDirectory(
    await files.realpath(repository),
    files,
  );
  let common = gitDir;
  try {
    const named = (await files.readText(join(gitDir, 'commondir'))).trim();
    if (named !== '') common = resolve(gitDir, named);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return await files.realpath(common);
}
