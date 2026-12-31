import { randomUUID } from 'node:crypto';
import {
  access,
  copyFile,
  lstat,
  stat,
  unlink,
  utimes,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type {
  ChangedFileInfo,
  ChangedFileStatus,
} from '@canopy/agent-transcript/types';
import { parseGitNameStatusZ, parseGitNumstatZ } from '../../git/change-set';

/**
 * CAN-9199 B3-E: the two Git tree reads a chat reset needs, copied from
 * Electron main's `lib/git-tree-snapshot.ts` (`captureWorkingTreeSha` and
 * `diffTreeObjects`). That file stays where it is: the archive files share
 * it. These copies run Git through an injected runner, so the daemon picks
 * the executable and environment, and they drop main's clean-snapshot cache
 * (a speed path only) and archive attribute overrides (resets never use
 * them).
 */

/** Runs one Git command in `cwd`; resolves with its trimmed stdout. */
export type ResetGitRunner = (request: {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly input?: string;
}) => Promise<string>;

const INDEX_FLAG_PATH_CHECK_CONCURRENCY = 32;
const GIT_OBJECT_ID_RE = /^[0-9a-f]{40,64}$/;
const BYTE_PRESERVING_GIT_CONFIG = [
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.eol=lf',
];

/**
 * The environment with ambient Git discovery, private-index and attribute
 * settings removed, as main's `archiveGitEnv`: only this module's explicit
 * overrides select the snapshot input.
 */
export function isolatedResetGitEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const isolated: Record<string, string | undefined> = {
    ...env,
    LC_ALL: 'C',
    GIT_NO_REPLACE_OBJECTS: '1',
  };
  for (const name of Object.keys(isolated))
    if (
      /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|ATTR_SOURCE)$/i.test(
        name,
      )
    )
      delete isolated[name];
  return isolated;
}

const bytePreservingConfig = (platform: NodeJS.Platform): string[] =>
  platform === 'win32'
    ? BYTE_PRESERVING_GIT_CONFIG
    : [...BYTE_PRESERVING_GIT_CONFIG, '-c', 'core.fileMode=true'];

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export interface ResetTreeSnapshotOptions {
  readonly run: ResetGitRunner;
  /** The base environment; isolated before use. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * The host OS (the daemon passes its PlatformServices answer): Windows
   * skips `core.fileMode`, as main's snapshot does.
   */
  readonly platform: NodeJS.Platform;
  /** Where the temporary index goes; the OS temp directory by default. */
  readonly tempDirectory?: string;
}

/** Main's `clearWorktreeOnlyIndexFlags` over the copied index. */
async function clearWorktreeOnlyIndexFlags(
  git: (args: readonly string[], input?: string) => Promise<string>,
  repoPath: string,
): Promise<string[]> {
  const entries = (await git(['ls-files', '-v', '-z']))
    .split('\0')
    .filter(Boolean)
    .map((entry) => ({ status: entry[0] ?? '', path: entry.slice(2) }));
  const assumeUnchanged = entries
    .filter(({ status }) => status === status.toLowerCase())
    .map(({ path }) => path);
  const candidates = entries
    .filter(({ status }) => status === 'S' || status === 's')
    .map(({ path }) => path);
  const present: string[] = [];
  const absent: string[] = [];
  for (
    let offset = 0;
    offset < candidates.length;
    offset += INDEX_FLAG_PATH_CHECK_CONCURRENCY
  ) {
    const checked = await Promise.all(
      candidates
        .slice(offset, offset + INDEX_FLAG_PATH_CHECK_CONCURRENCY)
        .map(async (path) => {
          try {
            await lstat(join(repoPath, path));
            return { path, exists: true };
          } catch (error) {
            if (isMissing(error)) return { path, exists: false };
            throw error;
          }
        }),
    );
    for (const { path, exists } of checked)
      (exists ? present : absent).push(path);
  }
  for (const [flag, paths] of [
    ['--no-assume-unchanged', assumeUnchanged],
    ['--no-skip-worktree', present],
  ] as const)
    if (paths.length > 0)
      await git(
        ['update-index', flag, '-z', '--stdin'],
        `${paths.join('\0')}\0`,
      );
  return absent;
}

/**
 * The tree of the checkout's working copy as it is now, tracked and
 * untracked files alike, written through a temporary index so the
 * checkout's own index is never touched.
 */
export async function captureWorkingTreeSha(
  repoPath: string,
  options: ResetTreeSnapshotOptions,
): Promise<string> {
  const base = isolatedResetGitEnv(options.env);
  const config = bytePreservingConfig(options.platform);
  const plain = (args: readonly string[]): Promise<string> =>
    options.run({ cwd: repoPath, args, env: base });
  const resolveGitPath = async (args: readonly string[]): Promise<string> => {
    const path = await plain(args);
    return isAbsolute(path) ? path : join(repoPath, path);
  };
  const indexPath = join(
    options.tempDirectory ?? tmpdir(),
    `canopy-idx-${randomUUID()}`,
  );
  const [gitDir, repoIndexPath] = await Promise.all([
    resolveGitPath(['rev-parse', '--git-dir']),
    resolveGitPath(['rev-parse', '--git-path', 'index']),
  ]);
  const env = {
    ...base,
    GIT_INDEX_FILE: indexPath,
    GIT_WORK_TREE: repoPath,
    GIT_DIR: gitDir,
  };
  const git = (args: readonly string[], input?: string): Promise<string> =>
    options.run({
      cwd: repoPath,
      args,
      env,
      ...(input !== undefined && { input }),
    });
  try {
    let absentSkipWorktreePaths: string[] = [];
    if (await pathExists(repoIndexPath)) {
      // Git rehashes entries no older than the index file's own mtime, so
      // the copy keeps the source's.
      const source = await stat(repoIndexPath);
      await copyFile(repoIndexPath, indexPath);
      await utimes(indexPath, source.atime, source.mtime);
      if ((await git(['ls-files', '--unmerged'])).length > 0) {
        // A conflicted index cannot be written as a tree: seed from HEAD.
        await git([...config, 'read-tree', 'HEAD']);
      } else {
        absentSkipWorktreePaths = await clearWorktreeOnlyIndexFlags(
          git,
          repoPath,
        );
        const autocrlf = await git([
          'config',
          '--default',
          'false',
          '--get',
          'core.autocrlf',
        ]);
        if (autocrlf === 'true' || autocrlf === 'input') {
          // Re-read with byte-preserving config so `add` hashes the bytes.
          const indexTree = await git(['write-tree']);
          await unlink(indexPath);
          await git([...config, 'read-tree', indexTree]);
        }
      }
    } else {
      let hasHead = true;
      try {
        await plain(['rev-parse', '--verify', 'HEAD']);
      } catch {
        hasHead = false;
      }
      await git([...config, 'read-tree', hasHead ? 'HEAD' : '--empty']);
    }
    await git(
      [
        ...config,
        'add',
        '--all',
        '--sparse',
        '--pathspec-from-file=-',
        '--pathspec-file-nul',
      ],
      `${[
        '.',
        ...absentSkipWorktreePaths.map((path) => `:(exclude,literal)${path}`),
      ].join('\0')}\0`,
    );
    return await git(['write-tree']);
  } finally {
    await Promise.all([
      unlink(indexPath).catch(() => undefined),
      unlink(`${indexPath}.lock`).catch(() => undefined),
    ]);
  }
}

function changedFileStatus(code: string): ChangedFileStatus {
  switch (code[0]) {
    case 'A':
      return 'added';
    case 'M':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'U':
      return 'unmerged';
    case 'T':
      return 'type-changed';
    default:
      return 'unknown';
  }
}

/** The files that differ between two trees, with line counts. */
export async function diffTreeObjects(
  repoPath: string,
  startTree: string,
  endTree: string,
  options: ResetTreeSnapshotOptions,
): Promise<ChangedFileInfo[]> {
  if (startTree === endTree && GIT_OBJECT_ID_RE.test(startTree)) return [];
  const env = isolatedResetGitEnv(options.env);
  const range = [`${startTree}^{tree}`, `${endTree}^{tree}`];
  const diff = (numstat: boolean): Promise<string> =>
    options.run({
      cwd: repoPath,
      args: [
        'diff',
        numstat ? '--numstat' : '--name-status',
        '-z',
        '--find-renames',
        '--find-copies',
        ...range,
      ],
      env,
    });
  const [status, numstat] = await Promise.all([diff(false), diff(true)]);
  const files = new Map<string, ChangedFileInfo>();
  for (const record of parseGitNameStatusZ(status))
    files.set(record.path, {
      path: record.path,
      status: changedFileStatus(record.code),
      insertions: 0,
      deletions: 0,
      ...(record.previousPath !== undefined &&
        (record.code.startsWith('R') || record.code.startsWith('C')) && {
          previousPath: record.previousPath,
        }),
    });
  for (const record of parseGitNumstatZ(numstat)) {
    const existing = files.get(record.path);
    if (!existing) continue;
    const binary = record.added === '-' && record.deleted === '-';
    files.set(record.path, {
      ...existing,
      insertions:
        record.added === '-' ? 0 : Number.parseInt(record.added, 10) || 0,
      deletions:
        record.deleted === '-' ? 0 : Number.parseInt(record.deleted, 10) || 0,
      ...(binary && { binary: true }),
    });
  }
  return [...files.values()];
}
