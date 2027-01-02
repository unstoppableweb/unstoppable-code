import { execFile } from 'node:child_process';
import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, parse, resolve, sep } from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { WorktreeDiscardSourceState } from '@canopy/protocol/remote-control/shell';
import { getResolvedGitExecutableForSpawn } from './git-executable';
import { archiveGitEnv } from './desktop-git-tree-snapshot';
import { isErrnoException } from './type-guards';

const GIT_PROBE_TIMEOUT_MS = 10_000;
const STATUS_PROBE_TIMEOUT_MS = 5_000;

interface GitRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runGitProbe(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<GitRun> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      executable,
      args,
      {
        cwd,
        env,
        timeout,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ code: 0, stdout, stderr });
          return;
        }
        const code: unknown = 'code' in error ? error.code : undefined;
        if (typeof code === 'number' && !error.killed)
          resolvePromise({ code, stdout, stderr });
        else
          reject(
            error instanceof Error ? error : new Error('Git probe failed'),
          );
      },
    );
  });
}

export async function isGitUsable(): Promise<boolean> {
  try {
    const executable = await getResolvedGitExecutableForSpawn(process.env);
    const run = await runGitProbe(
      executable,
      ['--version'],
      process.cwd(),
      archiveGitEnv(),
      GIT_PROBE_TIMEOUT_MS,
    );
    return run.code === 0 && /^git version /.test(run.stdout);
  } catch {
    return false;
  }
}

const NOT_A_REPOSITORY =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/m;
const DUBIOUS_OWNERSHIP = /dubious ownership|safe\.directory/;

function isMountParent(path: string): boolean {
  const resolved = resolve(path);
  const root = parse(resolved).root;
  if (resolved === root) return true;
  const parts = resolved.slice(root.length).split(sep).filter(Boolean);
  if (hostPlatformOperatingSystem() === 'win32') return false;
  if (parts.length === 1)
    return ['Volumes', 'media', 'mnt', 'net', 'Network'].includes(parts[0]);
  if (parts.length === 2) return parts[0] === 'media' || parts[0] === 'run';
  return parts.length === 3 && parts[0] === 'run' && parts[1] === 'media';
}

async function isUnmountedMountPoint(path: string): Promise<boolean> {
  const parent = dirname(path);
  if (parent === parse(parent).root || !isMountParent(parent)) return false;
  try {
    const [own, above] = await Promise.all([lstat(path), lstat(parent)]);
    return own.dev === above.dev;
  } catch {
    return true;
  }
}

export type SourcePathStep =
  | 'probe-git'
  | 'not-a-repository'
  | 'check-absent'
  | 'unverified';

type SourcePathEntry = Pick<
  Stats,
  | 'isDirectory'
  | 'isSymbolicLink'
  | 'isFile'
  | 'isFIFO'
  | 'isSocket'
  | 'isCharacterDevice'
  | 'isBlockDevice'
>;

const ABSENT_ERRNO_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);

export function sourcePathStep(
  entry:
    | { readonly stats: SourcePathEntry }
    | { readonly errorCode: string | undefined },
): SourcePathStep {
  if ('errorCode' in entry)
    return entry.errorCode !== undefined &&
      ABSENT_ERRNO_CODES.has(entry.errorCode)
      ? 'check-absent'
      : 'unverified';
  const { stats } = entry;
  if (stats.isDirectory() || stats.isSymbolicLink()) return 'probe-git';
  if (
    stats.isFile() ||
    stats.isFIFO() ||
    stats.isSocket() ||
    stats.isCharacterDevice() ||
    stats.isBlockDevice()
  )
    return 'not-a-repository';
  return 'unverified';
}

async function deepestExistingAncestor(path: string): Promise<string | null> {
  for (let current = dirname(resolve(path)); ; current = dirname(current)) {
    try {
      await lstat(current);
      return current;
    } catch (error) {
      if (
        !isErrnoException(error) ||
        error.code === undefined ||
        !ABSENT_ERRNO_CODES.has(error.code)
      )
        return null;
    }
    if (dirname(current) === current) return null;
  }
}

export interface ClassifiedSource {
  state: WorktreeDiscardSourceState;
  gitCommonDir?: string;
}

export async function classifyWorktreeSource(
  sourcePath: string,
): Promise<ClassifiedSource> {
  if (!isAbsolute(sourcePath)) return { state: 'unverified' };
  const step = sourcePathStep(
    await lstat(sourcePath).then(
      (stats) => ({ stats }),
      (error: unknown) => ({
        errorCode: isErrnoException(error) ? error.code : undefined,
      }),
    ),
  );
  if (step === 'unverified') return { state: 'unverified' };
  if (step === 'not-a-repository') return { state: 'gone-not-a-repository' };
  if (step === 'check-absent') {
    const ancestor = await deepestExistingAncestor(sourcePath);
    return ancestor !== null &&
      !isMountParent(ancestor) &&
      !(await isUnmountedMountPoint(ancestor))
      ? { state: 'gone-absent' }
      : { state: 'unverified' };
  }
  let executable: string;
  try {
    executable = await getResolvedGitExecutableForSpawn(process.env);
  } catch {
    return { state: 'unverified' };
  }
  const probe = async (ceiling: boolean): Promise<GitRun | null> =>
    runGitProbe(
      executable,
      ['rev-parse', '--git-common-dir'],
      sourcePath,
      {
        ...archiveGitEnv(),
        ...(ceiling ? { GIT_CEILING_DIRECTORIES: dirname(sourcePath) } : {}),
      },
      GIT_PROBE_TIMEOUT_MS,
    ).catch(() => null);
  const own = await probe(true);
  if (own === null) return { state: 'unverified' };
  if (own.code === 0) {
    const reported = own.stdout.trim();
    try {
      return {
        state: 'available',
        gitCommonDir: await realpath(resolve(sourcePath, reported)),
      };
    } catch {
      return { state: 'unverified' };
    }
  }
  if (
    own.code !== 128 ||
    !NOT_A_REPOSITORY.test(own.stderr) ||
    DUBIOUS_OWNERSHIP.test(own.stderr)
  )
    return { state: 'unverified' };
  const enclosing = await probe(false);
  if (
    enclosing === null ||
    enclosing.code !== 128 ||
    !NOT_A_REPOSITORY.test(enclosing.stderr) ||
    DUBIOUS_OWNERSHIP.test(enclosing.stderr)
  )
    return { state: 'unverified' };
  return { state: 'gone-not-a-repository' };
}

export async function readUncommittedChanges(
  checkoutPath: string,
): Promise<boolean | 'unknown'> {
  try {
    const executable = await getResolvedGitExecutableForSpawn(process.env);
    const run = await runGitProbe(
      executable,
      [
        '--no-optional-locks',
        'status',
        '--porcelain',
        '--untracked-files=normal',
      ],
      checkoutPath,
      { ...archiveGitEnv(), GIT_CEILING_DIRECTORIES: dirname(checkoutPath) },
      STATUS_PROBE_TIMEOUT_MS,
    );
    return run.code === 0 ? run.stdout.trim().length > 0 : 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function isUntouchedCheckout(
  checkoutPath: string,
  startCommit: string | undefined,
  multiRepoRoot: boolean,
): Promise<boolean> {
  if (!startCommit) return false;
  try {
    const executable = await getResolvedGitExecutableForSpawn(process.env);
    const run = await runGitProbe(
      executable,
      [
        '--no-optional-locks',
        'status',
        '--porcelain=v2',
        '--branch',
        '--no-ahead-behind',
        '--untracked-files=normal',
        '--ignored',
        '--ignore-submodules=none',
      ],
      checkoutPath,
      { ...archiveGitEnv(), GIT_CEILING_DIRECTORIES: dirname(checkoutPath) },
      STATUS_PROBE_TIMEOUT_MS,
    );
    if (run.code !== 0 || run.stderr) return false;
    const lines = run.stdout.split('\n');
    return (
      lines.includes(`# branch.oid ${startCommit}`) &&
      lines.every(
        (line) =>
          !line ||
          line.startsWith('# ') ||
          (multiRepoRoot && line === '! repos/'),
      )
    );
  } catch {
    return false;
  }
}
