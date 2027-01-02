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

const GIT_HEAD = /^(?:ref: refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})\s*$/;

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

async function nearestGitDirectory(
  start: string,
  files: Pick<WorkerGitRecordFiles, 'stat' | 'readText'>,
  checkoutOnly = false,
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
    if (checkoutOnly) throw new Error('The checkout has no .git entry.');
    if (await isGitDirectory(top, files)) return top;
    if (dirname(top) === top)
      throw new Error('No Git repository is at or above the location.');
  }
}

async function commonDirectory(
  gitDir: string,
  files: Pick<WorkerGitRecordFiles, 'readText' | 'realpath'>,
): Promise<string> {
  let common = gitDir;
  try {
    const named = (await files.readText(join(gitDir, 'commondir'))).trim();
    if (named !== '') common = resolve(gitDir, named);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return await files.realpath(common);
}

export async function gitCommonDirKey(
  repository: string,
  files: Pick<WorkerGitRecordFiles, 'stat' | 'readText' | 'realpath'>,
): Promise<string> {
  return commonDirectory(
    await nearestGitDirectory(await files.realpath(repository), files),
    files,
  );
}

export interface GitCheckoutDirectories {
  readonly workTree: string;
  readonly gitDir: string;
  readonly commonDir: string;
}

export async function gitCheckoutDirectories(
  checkout: string,
  files: Pick<WorkerGitRecordFiles, 'stat' | 'readText' | 'realpath'>,
): Promise<GitCheckoutDirectories> {
  const workTree = await files.realpath(checkout);
  const gitDir = await files.realpath(
    await nearestGitDirectory(workTree, files, true),
  );
  if (!(await files.stat(gitDir)).isDirectory())
    throw new Error('The checkout has no Git directory.');
  return { workTree, gitDir, commonDir: await commonDirectory(gitDir, files) };
}
