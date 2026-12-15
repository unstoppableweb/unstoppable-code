// One write gateway for github_pr_state (CAN-4176 PR 4): every write under a
// PR state directory goes through here. A path is judged after it is
// resolved: it must be absolute, carry no '..' segment, sit in a state
// directory the host recognises, and reach it through no symbolic link from
// the state directory down. Refusals never name the path.
import { lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  renameReplacing,
  type RenameReplacingOptions,
} from '../rename-replacing';
import { isErrnoException } from '../w5/maintenance-guards';

/** Canonical read-only snapshot paths under a worktree's GitHub PR state directory. */
export function githubPrStateSnapshotPaths(
  worktreeDataDir: string,
  repoStorageKey: string,
): {
  readonly currentSnapshotPath: string;
  readonly previousSnapshotPath: string;
} {
  const prDir = join(worktreeDataDir, 'github-pr', repoStorageKey);
  return {
    currentSnapshotPath: join(prDir, 'current.json'),
    previousSnapshotPath: join(prDir, 'previous.json'),
  };
}

export type GitHubPrStateWriteOp = 'mkdir' | 'writeFile' | 'rename' | 'rm';

export interface GitHubPrStateWrite {
  readonly op: GitHubPrStateWriteOp;
  readonly path: string;
}

export class GitHubPrStateWriteRefusedError extends Error {
  constructor(readonly op: GitHubPrStateWriteOp) {
    super('A write outside the GitHub PR state directory was refused.');
    this.name = 'GitHubPrStateWriteRefusedError';
  }
}

export interface GitHubPrStateWriter {
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  writeFile(
    path: string,
    data: string | Uint8Array,
    encoding?: BufferEncoding,
  ): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(
    path: string,
    options?: { force?: boolean; recursive?: boolean },
  ): Promise<void>;
}

export interface GitHubPrStateWriterOptions {
  /** True only for a directory the host resolves as a PR state directory. */
  readonly isStateDir: (directory: string) => boolean;
  readonly onWrite?: (write: GitHubPrStateWrite) => void;
  /** Host platform. Only `win32` retries transient rename errors. */
  readonly platform?: RenameReplacingOptions['platform'];
  /** Optional rename override for tests. */
  readonly rename?: RenameReplacingOptions['rename'];
  /** Optional retry backoff delay override for tests. */
  readonly sleep?: RenameReplacingOptions['sleep'];
}

function ancestorsOrSelf(path: string): string[] {
  const out = [path];
  for (
    let current = path;
    dirname(current) !== current;
    current = dirname(current)
  )
    out.push(dirname(current));
  return out;
}

async function isSymbolicLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

export function createGitHubPrStateWriter(
  options: GitHubPrStateWriterOptions,
): GitHubPrStateWriter {
  const { isStateDir, onWrite } = options;

  /** `anchor` is the path itself for mkdir and rm, and its parent for file writes. */
  async function admit(
    op: GitHubPrStateWriteOp,
    path: string,
    anchorIsSelf: boolean,
  ): Promise<string> {
    if (
      typeof path !== 'string' ||
      !isAbsolute(path) ||
      path.split(/[\\/]/).includes('..')
    )
      throw new GitHubPrStateWriteRefusedError(op);
    const target = resolve(path);
    const anchor = anchorIsSelf ? target : dirname(target);
    const stateDir = ancestorsOrSelf(anchor).find((candidate) =>
      isStateDir(candidate),
    );
    if (!stateDir) throw new GitHubPrStateWriteRefusedError(op);
    for (const step of ancestorsOrSelf(target)) {
      if (await isSymbolicLink(step))
        throw new GitHubPrStateWriteRefusedError(op);
      if (step === stateDir) break;
    }
    const realState = await realpathOrNull(stateDir);
    const realAnchor = await realpathOrNull(anchor);
    if (
      realState !== null &&
      realAnchor !== null &&
      realAnchor !== realState &&
      !realAnchor.startsWith(realState + sep)
    )
      throw new GitHubPrStateWriteRefusedError(op);
    return target;
  }

  const record = (op: GitHubPrStateWriteOp, path: string): void => {
    try {
      onWrite?.({ op, path });
    } catch {
      // An observer must not change the write.
    }
  };

  return {
    async mkdir(path, mkdirOptions) {
      const target = await admit('mkdir', path, true);
      await mkdir(target, mkdirOptions);
      record('mkdir', target);
    },
    async writeFile(path, data, encoding) {
      const target = await admit('writeFile', path, false);
      await writeFile(target, data, encoding);
      record('writeFile', target);
    },
    async rename(from, to) {
      const source = await admit('rename', from, false);
      const target = await admit('rename', to, false);
      await renameReplacing(source, target, {
        platform: options.platform ?? null,
        rename: options.rename,
        sleep: options.sleep,
      });
      record('rename', target);
    },
    async rm(path, rmOptions) {
      const target = await admit('rm', path, true);
      await rm(target, rmOptions);
      record('rm', target);
    },
  };
}
