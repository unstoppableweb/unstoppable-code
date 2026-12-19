// One write gateway for github_pr_state (CAN-4176 PR 4): every write under a
// PR state directory goes through here. A path is judged after it is
// resolved: it must be absolute, carry no '..' segment, sit in a state
// directory the host recognises, and reach it through no symbolic link from
// the state directory down. Refusals never name the path.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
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

/**
 * The PR poller's guard for the writes made inside `run` (CAN-9912): every
 * write through a gateway checks it after the path is validated, right
 * before the filesystem call, and refuses with {@link GitHubPrStateStaleWriteError}
 * once it no longer stands. Writes outside `run`, or inside
 * {@link withoutPrStateWriteGuard}, are not guarded.
 */
const writeGuard = new AsyncLocalStorage<(() => boolean) | null>();

export function withPrStateWriteGuard<T>(
  guard: (() => boolean) | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return guard ? writeGuard.run(guard, run) : run();
}

/** Settles work already committed (a ledger-accepted advance): never refused. */
export function withoutPrStateWriteGuard<T>(run: () => Promise<T>): Promise<T> {
  return writeGuard.run(null, run);
}

export class GitHubPrStateStaleWriteError extends Error {
  constructor(readonly op: GitHubPrStateWriteOp) {
    super('The PR read no longer stands: a PR state write for it was refused.');
    this.name = 'GitHubPrStateStaleWriteError';
  }
}

function assertWriteStands(op: GitHubPrStateWriteOp): void {
  const guard = writeGuard.getStore();
  if (guard && !guard()) throw new GitHubPrStateStaleWriteError(op);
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
  /**
   * Moves a staged file set into place as one unit. Every path (the marker,
   * each source and each destination) is validated first; the guard then
   * decides once, right before the first filesystem call, and a set it let
   * through completes whatever the guard says later.
   */
  promote(set: GitHubPrStatePromotionSet): Promise<void>;
}

/** One file of a {@link GitHubPrStatePromotionSet}. */
export interface GitHubPrStatePromotion {
  readonly from: string;
  readonly to: string;
  /** False when the set holds no such file: a missing `from` then removes `to`. */
  readonly present: boolean;
}

export interface GitHubPrStatePromotionSet {
  /**
   * Records the set for recovery: written before the first move (`data`
   * null: already written) and removed once every move is done, so a set
   * interrupted after its decision can be finished.
   */
  readonly marker: {
    readonly path: string;
    readonly data: { version: 1; current: boolean; previous: boolean } | null;
    /** Expected contents in move order when resuming a journaled promotion. */
    readonly digests?: readonly (string | null)[];
  };
  readonly moves: readonly GitHubPrStatePromotion[];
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
      assertWriteStands('mkdir');
      await mkdir(target, mkdirOptions);
      record('mkdir', target);
    },
    async writeFile(path, data, encoding) {
      const target = await admit('writeFile', path, false);
      assertWriteStands('writeFile');
      await writeFile(target, data, encoding);
      record('writeFile', target);
    },
    async rename(from, to) {
      const source = await admit('rename', from, false);
      const target = await admit('rename', to, false);
      assertWriteStands('rename');
      await renameReplacing(source, target, {
        platform: options.platform ?? null,
        rename: options.rename,
        sleep: options.sleep,
      });
      record('rename', target);
    },
    async rm(path, rmOptions) {
      const target = await admit('rm', path, true);
      assertWriteStands('rm');
      await rm(target, rmOptions);
      record('rm', target);
    },
    async promote(set) {
      const marker = await admit('writeFile', set.marker.path, false);
      const moves: Array<{ source: string; target: string; present: boolean }> =
        [];
      for (const move of set.moves) {
        moves.push({
          source: await admit('rename', move.from, false),
          target: await admit('rename', move.to, false),
          present: move.present,
        });
      }
      const digest = async (path: string): Promise<string> =>
        createHash('sha256')
          .update(await readFile(path))
          .digest('hex');
      // Record the staged contents before any move. A missing source on a
      // retry is only evidence of completion if the destination matches.
      const journal =
        set.marker.data === null
          ? null
          : JSON.stringify({
              ...set.marker.data,
              digests: await Promise.all(
                moves.map((move) =>
                  move.present ? digest(move.source) : Promise.resolve(null),
                ),
              ),
            });
      assertWriteStands('rename');
      if (journal !== null) {
        await writeFile(marker, journal, 'utf8');
        record('writeFile', marker);
      }
      for (const [index, move] of moves.entries()) {
        if (!move.present) {
          await rm(move.target, { force: true });
          record('rm', move.target);
          continue;
        }
        try {
          await renameReplacing(move.source, move.target, {
            platform: options.platform ?? null,
            rename: options.rename,
            sleep: options.sleep,
          });
          record('rename', move.target);
        } catch (error) {
          if (
            journal !== null ||
            !isErrnoException(error) ||
            error.code !== 'ENOENT'
          )
            throw error;
          const expected = set.marker.digests?.[index];
          if (!expected || (await digest(move.target)) !== expected)
            throw error;
        }
      }
      await rm(marker, { force: true });
      record('rm', marker);
    },
  };
}
