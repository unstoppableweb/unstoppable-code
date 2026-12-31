import { spawn } from 'node:child_process';
import { constants, type BigIntStats } from 'node:fs';
import {
  copyFile,
  access,
  lstat,
  open,
  readdir,
  stat,
  unlink,
  utimes,
} from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { devNull, tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import type { ArchivedGitAttributePolicy } from '../archive/io/archived-git-state';
import type { ChangedFileInfo } from './changed-files';
import {
  GIT_ATTRIBUTE_SOURCE_MIN_VERSION,
  gitVersionSupportsAttributeSource,
  parseGitVersionNumbers,
} from '@canopy/protocol/git-executable';
import { parseDiffOutput } from './git-diff-parser';
import { isErrnoException } from '../type-guards';
import { localGitHost } from './local-git-host';
import {
  GIT_CAPTURE_CONFLICTS,
  GIT_CAPTURE_DIRTY_SUBMODULE,
  GIT_CAPTURE_EXTERNAL_TRANSFORMING_ATTRIBUTE,
  GIT_CAPTURE_INTENT_TO_ADD,
  GIT_CAPTURE_NESTED_REPOSITORY,
  GIT_CAPTURE_TRANSFORMING_ATTRIBUTE,
  worktreeSnapshotRefusal,
} from './worktree-snapshot-refusal';

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 1024 * 1024 * 8;
const ARCHIVE_DIFF_TIMEOUT_MS = 60_000;
export const ARCHIVE_DIFF_MAX_RECORDS = 50_000;
export const ARCHIVED_GIT_DIFF_CANCELLED_MESSAGE =
  'Archived Git diff was cancelled.';
const INDEX_FLAG_PATH_CHECK_CONCURRENCY = 32;
const GIT_OBJECT_ID_RE = /^[0-9a-f]{40,64}$/;
const BYTE_PRESERVING_GIT_CONFIG = [
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.eol=lf',
];
const TRANSFORMING_ATTRIBUTES = [
  'filter',
  'text',
  'eol',
  'working-tree-encoding',
  'ident',
  'crlf',
];

export interface GitSnapshotAttributeOptions {
  attributeSource?: string;
}

export type WorktreeSnapshotAttributeMode =
  | 'negotiate'
  | 'legacy'
  | ArchivedGitAttributePolicy;

export interface WorktreeSnapshotSupport {
  attributePolicy?: ArchivedGitAttributePolicy;
  attributes: GitSnapshotAttributeOptions;
}

export interface GitTreeSnapshotRuntime {
  resolveExecutable(): Promise<string>;
  environment(): NodeJS.ProcessEnv;
  signal?: AbortSignal;
  detached?: boolean;
  childStarted?(pid: number): void;
  childExited?(
    pid: number,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void;
  terminateChild?(pid: number): Promise<void>;
}

let gitTreeSnapshotRuntime: GitTreeSnapshotRuntime = {
  resolveExecutable: (): Promise<string> =>
    Promise.resolve(process.env.CANOPY_GIT_EXECUTABLE?.trim() || 'git'),
  environment: (): NodeJS.ProcessEnv => process.env,
};

export const GIT_STATUS_COALESCE_TTL_MS = 250;
const GIT_STATUS_CACHE_MAX_ENTRIES = 256;
const CLEAN_SNAPSHOT_CACHE_MAX_ENTRIES = 256;
const REPO_WRITE_GENERATION_MAX_ENTRIES = 1024;
const CLEAN_WORKING_TREE_STATUS_ARGS = [
  'status',
  '--porcelain=v2',
  '--branch',
  '-z',
  '--untracked-files=normal',
  '--ignore-submodules=none',
] as const;
const GLOBAL_GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--attr-source',
  '--exec-path',
  '--list-cmds',
]);
const PURE_READ_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status',
  'diff',
  'diff-tree',
  'diff-files',
  'diff-index',
  'rev-parse',
  'rev-list',
  'ls-files',
  'ls-tree',
  'ls-remote',
  'cat-file',
  'show',
  'show-ref',
  'for-each-ref',
  'log',
  'merge-base',
  'merge-tree',
  'name-rev',
  'describe',
  'range-diff',
  'blame',
  'check-attr',
  'check-ignore',
  'check-ref-format',
  'version',
]);
const CONFIG_READ_FLAGS: ReadonlySet<string> = new Set([
  '--get',
  '--get-all',
  '--get-regexp',
  '--list',
  '-l',
]);
const CONFIG_WRITE_FLAGS: ReadonlySet<string> = new Set([
  '--unset',
  '--unset-all',
  '--add',
  '--replace-all',
  '--remove-section',
  '--rename-section',
]);
const BRANCH_WRITE_FLAGS: ReadonlySet<string> = new Set([
  '-d',
  '-D',
  '-m',
  '-M',
  '-c',
  '-C',
  '-f',
  '-u',
  '--force',
  '--delete',
  '--move',
  '--copy',
  '--set-upstream-to',
  '--unset-upstream',
]);

export interface CoalescedGitStatusOptions {
  attributes?: GitSnapshotAttributeOptions;
  env?: NodeJS.ProcessEnv;
  ttlMs?: number;
  fresh?: boolean;
  trim?: boolean;
  now?: () => number;
  runnerKey?: string;
  run?: () => Promise<string>;
}

interface InFlightStatusEntry {
  readonly promise: Promise<string>;
  readonly generation: string;
  readonly repoPath: string;
  populateTtl: boolean;
}

interface CachedStatusEntry {
  readonly output: string;
  readonly completedAt: number;
  readonly generation: string;
  readonly repoPath: string;
}

interface CleanSnapshotEntry {
  readonly headOid: string;
  readonly treeSha: string;
  readonly indexPath: string;
  readonly indexFingerprint: string;
  readonly generation: string;
}

let globalWriteGeneration = 0;
const repoWriteGenerations = new Map<string, number>();
const inFlightGitStatus = new Map<string, InFlightStatusEntry>();
const gitStatusTtlCache = new Map<string, CachedStatusEntry>();
const lastCleanSnapshots = new Map<string, CleanSnapshotEntry>();

function normalizeRepoCachePath(repoPath: string): string {
  const resolved = resolve(repoPath);
  return localGitHost().operatingSystem() === 'win32'
    ? resolved.toLowerCase()
    : resolved;
}

function getRepoGenerationKey(normalizedRepoPath: string): string {
  return `${String(globalWriteGeneration)}:${String(repoWriteGenerations.get(normalizedRepoPath) ?? 0)}`;
}

export function invalidateGitStatusCache(repoPath?: string): void {
  if (repoPath === undefined) {
    globalWriteGeneration += 1;
    repoWriteGenerations.clear();
    inFlightGitStatus.clear();
    gitStatusTtlCache.clear();
    lastCleanSnapshots.clear();
    return;
  }
  const normalized = normalizeRepoCachePath(repoPath);
  if (
    !repoWriteGenerations.has(normalized) &&
    repoWriteGenerations.size >= REPO_WRITE_GENERATION_MAX_ENTRIES
  ) {
    globalWriteGeneration += 1;
    repoWriteGenerations.clear();
    inFlightGitStatus.clear();
    gitStatusTtlCache.clear();
    lastCleanSnapshots.clear();
    return;
  }
  repoWriteGenerations.set(
    normalized,
    (repoWriteGenerations.get(normalized) ?? 0) + 1,
  );
  for (const [key, entry] of inFlightGitStatus) {
    if (entry.repoPath === normalized) {
      inFlightGitStatus.delete(key);
    }
  }
  for (const [key, entry] of gitStatusTtlCache) {
    if (entry.repoPath === normalized) {
      gitStatusTtlCache.delete(key);
    }
  }
  lastCleanSnapshots.delete(normalized);
}

export function isGitWriteSubcommand(args: readonly string[]): boolean {
  let index = 0;
  while (index < args.length) {
    const token = args[index];
    if (token === undefined) break;
    if (token === '--version' || token === '-v') return false;
    if (GLOBAL_GIT_VALUE_OPTIONS.has(token)) {
      index += 2;
      continue;
    }
    if (token.startsWith('-')) {
      index += 1;
      continue;
    }
    break;
  }
  const subcommand = args[index];
  if (subcommand === undefined) return true;
  if (PURE_READ_GIT_SUBCOMMANDS.has(subcommand)) return false;

  const rest = args.slice(index + 1);
  if (subcommand === 'hash-object') {
    return rest.includes('-w') || rest.includes('--write');
  }
  if (subcommand === 'config') {
    return (
      !rest.some((arg) => CONFIG_READ_FLAGS.has(arg)) ||
      rest.some((arg) => CONFIG_WRITE_FLAGS.has(arg))
    );
  }
  if (subcommand === 'worktree') {
    const firstNonOption = rest.find((arg) => !arg.startsWith('-'));
    return firstNonOption !== 'list';
  }
  if (subcommand === 'stash') {
    const firstNonOption = rest.find((arg) => !arg.startsWith('-'));
    return firstNonOption !== 'list' && firstNonOption !== 'show';
  }
  if (subcommand === 'branch') {
    const isList = rest.includes('--list') || rest.includes('--show-current');
    const hasWriteFlag = rest.some(
      (arg) =>
        BRANCH_WRITE_FLAGS.has(arg) || arg.startsWith('--set-upstream-to='),
    );
    return !isList || hasWriteFlag;
  }
  if (subcommand === 'remote') {
    if (
      rest.length === 0 ||
      rest.every((arg) => arg === '-v' || arg === '--verbose')
    ) {
      return false;
    }
    const firstNonOption = rest.find((arg) => !arg.startsWith('-'));
    return firstNonOption !== 'get-url' && firstNonOption !== 'show';
  }
  if (subcommand === 'update-ref') {
    let refIndex = 0;
    while (refIndex < rest.length) {
      const arg = rest[refIndex];
      if (arg === undefined) return true;
      if (arg === '--' || arg === '--end-of-options') {
        refIndex += 1;
        break;
      }
      if (arg === '-d' || arg === '--no-deref') {
        refIndex += 1;
        continue;
      }
      if (arg.startsWith('-')) return true;
      break;
    }
    const targetRef = rest[refIndex];
    return targetRef === undefined || !targetRef.startsWith('refs/app/');
  }
  return true;
}

function buildStatusCacheKey(
  normalizedRepoPath: string,
  gitArgs: readonly string[],
  runnerKey: string,
  trim: boolean,
  env: NodeJS.ProcessEnv | undefined,
): string {
  const envEntries = env
    ? Object.keys(env)
        .filter((name) => /^(GIT_|LC_|LANG$)/i.test(name))
        .sort()
        .map((name) => [name, env[name] ?? null])
    : null;
  return JSON.stringify([
    normalizedRepoPath,
    runnerKey,
    trim,
    gitArgs,
    envEntries,
  ]);
}

function pruneGitStatusCache(nowMs: number): void {
  if (gitStatusTtlCache.size < GIT_STATUS_CACHE_MAX_ENTRIES) return;
  for (const [key, entry] of gitStatusTtlCache) {
    const age = nowMs - entry.completedAt;
    if (
      entry.generation !== getRepoGenerationKey(entry.repoPath) ||
      age < 0 ||
      age >= GIT_STATUS_COALESCE_TTL_MS
    ) {
      gitStatusTtlCache.delete(key);
    }
  }
  while (gitStatusTtlCache.size >= GIT_STATUS_CACHE_MAX_ENTRIES) {
    const oldestKey = gitStatusTtlCache.keys().next().value;
    if (oldestKey === undefined) break;
    gitStatusTtlCache.delete(oldestKey);
  }
}

export function runCoalescedGitStatus(
  repoPath: string,
  gitArgs: readonly string[],
  options: CoalescedGitStatusOptions = {},
): Promise<string> {
  if (!options.run && gitTreeSnapshotRuntime.signal?.aborted) {
    return Promise.reject(new Error(ARCHIVED_GIT_DIFF_CANCELLED_MESSAGE));
  }
  const normalizedRepoPath = normalizeRepoCachePath(repoPath);
  const ttlMs = options.ttlMs ?? GIT_STATUS_COALESCE_TTL_MS;
  const fresh = options.fresh === true;
  const trim = options.trim ?? false;
  const now = options.now ?? Date.now;
  const runnerKey = options.runnerKey ?? (options.run ? 'custom' : 'snapshot');
  const effectiveEnv = options.run
    ? options.env
    : (options.env ?? snapshotGitEnv(options.attributes));
  const cacheKey = buildStatusCacheKey(
    normalizedRepoPath,
    gitArgs,
    runnerKey,
    trim,
    effectiveEnv,
  );
  const generation = getRepoGenerationKey(normalizedRepoPath);

  if (!fresh && ttlMs > 0) {
    const cached = gitStatusTtlCache.get(cacheKey);
    if (cached) {
      const age = now() - cached.completedAt;
      if (cached.generation === generation && age >= 0 && age < ttlMs) {
        return Promise.resolve(cached.output);
      }
      gitStatusTtlCache.delete(cacheKey);
    }
  }

  if (!fresh) {
    const existing = inFlightGitStatus.get(cacheKey);
    if (existing) {
      if (existing.generation === generation) {
        if (ttlMs > 0) existing.populateTtl = true;
        return existing.promise;
      }
      inFlightGitStatus.delete(cacheKey);
    }
  }

  let rawPromise: Promise<string>;
  try {
    rawPromise = options.run
      ? options.run()
      : runGitCommandText({
          repoPath,
          gitArgs: [...gitArgs],
          env: effectiveEnv ?? snapshotGitEnv(options.attributes),
          trim,
        });
  } catch (error: unknown) {
    return Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  }

  const entryState = { populateTtl: ttlMs > 0 };
  const cleanupInFlight = (): void => {
    if (inFlightGitStatus.get(cacheKey)?.promise === tracked) {
      inFlightGitStatus.delete(cacheKey);
    }
  };
  const tracked: Promise<string> = rawPromise.then(
    (output) => {
      cleanupInFlight();
      if (
        entryState.populateTtl &&
        getRepoGenerationKey(normalizedRepoPath) === generation
      ) {
        const completedAt = now();
        pruneGitStatusCache(completedAt);
        gitStatusTtlCache.set(cacheKey, {
          output,
          completedAt,
          generation,
          repoPath: normalizedRepoPath,
        });
      }
      return output;
    },
    (error: unknown) => {
      cleanupInFlight();
      throw error;
    },
  );
  const storedEntry: InFlightStatusEntry = {
    promise: tracked,
    generation,
    repoPath: normalizedRepoPath,
    get populateTtl(): boolean {
      return entryState.populateTtl;
    },
    set populateTtl(value: boolean) {
      entryState.populateTtl = value;
    },
  };
  inFlightGitStatus.set(cacheKey, storedEntry);
  return tracked;
}

export function setGitTreeSnapshotRuntime(
  runtime?: GitTreeSnapshotRuntime,
): void {
  gitTreeSnapshotRuntime = runtime ?? {
    resolveExecutable: (): Promise<string> =>
      Promise.resolve(process.env.CANOPY_GIT_EXECUTABLE?.trim() || 'git'),
    environment: (): NodeJS.ProcessEnv => process.env,
  };
  invalidateGitStatusCache();
}

export function archiveGitEnv(
  env: NodeJS.ProcessEnv = gitTreeSnapshotRuntime.environment(),
): NodeJS.ProcessEnv {
  const isolated: NodeJS.ProcessEnv = {
    ...env,
    LC_ALL: 'C',
    GIT_NO_REPLACE_OBJECTS: '1',
  };
  for (const name of Object.keys(isolated)) {
    if (
      /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|ATTR_SOURCE)$/i.test(
        name,
      )
    ) {
      delete isolated[name];
    }
  }
  return isolated;
}

function snapshotGitEnv(
  attributes: GitSnapshotAttributeOptions = {},
  env: NodeJS.ProcessEnv = archiveGitEnv(),
): NodeJS.ProcessEnv {
  return attributes.attributeSource
    ? {
        ...env,
        GIT_ATTR_SOURCE: attributes.attributeSource,
        GIT_OPTIONAL_LOCKS: '0',
      }
    : env;
}

function getBytePreservingGitConfig(): string[] {
  if (localGitHost().operatingSystem() === 'win32')
    return BYTE_PRESERVING_GIT_CONFIG;
  return [...BYTE_PRESERVING_GIT_CONFIG, '-c', 'core.fileMode=true'];
}

function buildGitEnv(
  indexPath: string,
  repoPath: string,
  gitDir: string,
  attributes: GitSnapshotAttributeOptions = {},
): NodeJS.ProcessEnv {
  return {
    ...snapshotGitEnv(attributes),
    GIT_INDEX_FILE: indexPath,
    GIT_WORK_TREE: repoPath,
    GIT_DIR: gitDir,
  };
}

interface GitCommandArgs {
  repoPath: string;
  gitArgs: string[];
  env: NodeJS.ProcessEnv;
  input?: string | Buffer;
}

async function runGitCommandText(
  args: GitCommandArgs & { trim?: boolean },
): Promise<string> {
  const value = (await runGitCommand(args)).toString('utf8');
  return args.trim === false ? value : value.trim();
}

async function runGitCommand(args: GitCommandArgs): Promise<Buffer> {
  const runtime = gitTreeSnapshotRuntime;
  if (runtime.signal?.aborted) {
    throw new Error(ARCHIVED_GIT_DIFF_CANCELLED_MESSAGE);
  }
  const executable = await runtime.resolveExecutable();
  return new Promise<Buffer>((resolvePromise, reject) => {
    const child = spawn(executable, args.gitArgs, {
      cwd: args.repoPath,
      env: localGitHost().requestEnvironment(args.env),
      detached: runtime.detached ?? false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: localGitHost().operatingSystem() === 'win32',
    });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let settled = false;
    let spawned = false;
    let terminationError: Error | undefined;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      runtime.signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolvePromise(stdout);
    };
    const stop = (error: Error): void => {
      terminationError ??= error;
      if (child.pid && runtime.terminateChild) {
        void runtime.terminateChild(child.pid).catch(() => {
          child.kill('SIGKILL');
        });
      } else {
        child.kill('SIGKILL');
      }
    };
    const abort = (): void =>
      stop(new Error(ARCHIVED_GIT_DIFF_CANCELLED_MESSAGE));
    const timer = setTimeout(
      () => stop(new Error('Git command timed out.')),
      GIT_TIMEOUT_MS,
    );
    timer.unref?.();
    runtime.signal?.addEventListener('abort', abort, { once: true });
    child.once('spawn', () => {
      spawned = true;
      if (child.pid) runtime.childStarted?.(child.pid);
      if (runtime.signal?.aborted) abort();
    });
    child.stdout.on('data', (chunk: Buffer) => {
      stdout = Buffer.concat([stdout, chunk]);
      if (stdout.length + stderr.length > GIT_MAX_BUFFER) {
        stop(new Error('Git command output exceeded its limit.'));
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk]);
      if (stdout.length + stderr.length > GIT_MAX_BUFFER) {
        stop(new Error('Git command output exceeded its limit.'));
      }
    });
    child.once('error', (error) => {
      if (!spawned) finish(terminationError ?? error);
      else stop(error);
    });
    child.once('close', (code, signal) => {
      if (child.pid) runtime.childExited?.(child.pid, code, signal);
      if (terminationError) {
        finish(terminationError);
      } else if (code !== 0) {
        finish(
          new Error(
            stderr.toString('utf8').trim() ||
              `Git command exited with code ${String(code)}.`,
          ),
        );
      } else {
        finish();
      }
    });
    child.stdin.on('error', (error) => {
      if (!isErrnoException(error) || error.code !== 'EPIPE') stop(error);
    });
    child.stdin.end(args.input);
  });
}

async function runGitWithEnv(
  repoPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return runGitCommandText({ repoPath, gitArgs: args, env });
}

async function runGitWithEnvAndInput(
  repoPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  input: string,
): Promise<void> {
  await runGitCommandText({ repoPath, gitArgs: args, env, input });
}

async function clearWorktreeOnlyIndexFlags(
  repoPath: string,
  env: NodeJS.ProcessEnv,
): Promise<{
  absentSkipWorktreePaths: string[];
  hadWorktreeOnlyFlags: boolean;
}> {
  const entries = await runGitWithEnv(repoPath, ['ls-files', '-v', '-z'], env);
  const parsedEntries = entries
    .split('\0')
    .filter(Boolean)
    .map((entry) => ({ status: entry[0], path: entry.slice(2) }));
  const assumeUnchangedPaths = parsedEntries
    .filter(({ status }) => status === status.toLowerCase())
    .map(({ path }) => path);
  const skipWorktreeCandidates = parsedEntries
    .filter(({ status }) => status === 'S' || status === 's')
    .map(({ path }) => path);
  const skipWorktreePaths: string[] = [];
  const absentSkipWorktreePaths: string[] = [];
  for (
    let offset = 0;
    offset < skipWorktreeCandidates.length;
    offset += INDEX_FLAG_PATH_CHECK_CONCURRENCY
  ) {
    const candidates = skipWorktreeCandidates.slice(
      offset,
      offset + INDEX_FLAG_PATH_CHECK_CONCURRENCY,
    );
    const checked = await Promise.all(
      candidates.map(async (path) => {
        try {
          await lstat(join(repoPath, path));
          return { path, exists: true };
        } catch (error) {
          if (
            isErrnoException(error) &&
            (error.code === 'ENOENT' || error.code === 'ENOTDIR')
          ) {
            return { path, exists: false };
          }
          throw error;
        }
      }),
    );
    for (const { path, exists } of checked) {
      (exists ? skipWorktreePaths : absentSkipWorktreePaths).push(path);
    }
  }
  for (const [flag, paths] of [
    ['--no-assume-unchanged', assumeUnchangedPaths],
    ['--no-skip-worktree', skipWorktreePaths],
  ] as const) {
    if (paths.length === 0) continue;
    await runGitWithEnvAndInput(
      repoPath,
      ['update-index', flag, '-z', '--stdin'],
      env,
      `${paths.join('\0')}\0`,
    );
  }
  return {
    absentSkipWorktreePaths,
    hadWorktreeOnlyFlags:
      assumeUnchangedPaths.length > 0 || skipWorktreeCandidates.length > 0,
  };
}

async function runGit(
  repoPath: string,
  args: string[],
  attributes: GitSnapshotAttributeOptions = {},
): Promise<string> {
  return runGitWithEnv(repoPath, args, snapshotGitEnv(attributes));
}

export interface GitCommandScope {
  config: readonly string[];
  env: Readonly<Record<string, string>>;
}

const UNSCOPED: GitCommandScope = { config: [], env: {} };

async function runGitPathBytes(
  repoPath: string,
  args: string[],
  scope: GitCommandScope = UNSCOPED,
): Promise<Buffer> {
  return runGitCommand({
    repoPath,
    gitArgs: [...scope.config, ...args],
    env: { ...snapshotGitEnv(), ...scope.env },
  });
}

class TransformingAttributeFound extends Error {
  public constructor(
    public readonly relativePath: string,
    public readonly attribute: string,
  ) {
    super('Transforming Git attribute found.');
  }
}

function describeTransformingAttribute(attribute: string): string {
  return attribute === 'filter'
    ? 'transforming Git filter'
    : `transforming Git attribute "${attribute}"`;
}

const AMBIGUOUS_FILTER_DRIVERS: ReadonlySet<string> = new Set([
  'unset',
  'unspecified',
]);

const FILTER_COMMAND_KEYS: ReadonlySet<string> = new Set([
  'clean',
  'smudge',
  'process',
]);

export const AMBIGUOUS_FILTER_DRIVER_OVERRIDES: readonly string[] = [
  ...AMBIGUOUS_FILTER_DRIVERS,
].flatMap((driver) => [
  ...[...FILTER_COMMAND_KEYS].flatMap((key) => [
    '-c',
    `filter.${driver}.${key}=`,
  ]),
  '-c',
  `filter.${driver}.required=false`,
]);

const GIT_CONFIG_FALSE_VALUES: ReadonlySet<string> = new Set([
  '',
  'false',
  'no',
  'off',
  '0',
]);

async function configuredAmbiguousFilterDrivers(
  repoPath: string,
  scope: GitCommandScope,
): Promise<ReadonlySet<string>> {
  const listing = await runGitCommandText({
    repoPath,
    gitArgs: [...scope.config, 'config', '-z', '--list'],
    env: { ...archiveGitEnv(), ...scope.env },
    trim: false,
  });
  const settings = new Map<string, string | null>();
  for (const entry of listing.split('\0')) {
    const newline = entry.indexOf('\n');
    const name = newline === -1 ? entry : entry.slice(0, newline);
    if (!name.startsWith('filter.')) continue;
    settings.set(name, newline === -1 ? null : entry.slice(newline + 1));
  }
  const drivers = new Set<string>();
  for (const [name, value] of settings) {
    const keyStart = name.lastIndexOf('.');
    const driver = name.slice('filter.'.length, keyStart);
    if (!AMBIGUOUS_FILTER_DRIVERS.has(driver)) continue;
    const key = name.slice(keyStart + 1);
    if (FILTER_COMMAND_KEYS.has(key) && value === '') continue;
    if (
      key === 'required' &&
      value !== null &&
      GIT_CONFIG_FALSE_VALUES.has(value.toLowerCase())
    )
      continue;
    drivers.add(driver);
  }
  return drivers;
}

function isTransformingAttributeValue(
  attribute: string,
  value: string,
  ambiguousFilterDrivers: ReadonlySet<string>,
): boolean {
  if (!TRANSFORMING_ATTRIBUTES.includes(attribute)) return false;
  if (value !== 'unset' && value !== 'unspecified') return true;
  return attribute === 'filter' && ambiguousFilterDrivers.has(value);
}

async function findTransformingAttribute(
  repoPath: string,
  snapshotPaths: Buffer,
  attributes: GitSnapshotAttributeOptions,
  scope: GitCommandScope = UNSCOPED,
): Promise<TransformingAttributeFound | undefined> {
  if (snapshotPaths.length === 0) return undefined;
  const ambiguousFilterDrivers = await configuredAmbiguousFilterDrivers(
    repoPath,
    scope,
  );
  const selection =
    ambiguousFilterDrivers.size > 0 ? ['--all'] : TRANSFORMING_ATTRIBUTES;
  let field = 0;
  let relativePath = '';
  let attribute = '';
  try {
    await streamGitNulTokens({
      repoPath,
      gitArgs: [...scope.config, 'check-attr', '-z', '--stdin', ...selection],
      input: snapshotPaths,
      operation: 'attribute check',
      timeoutMs: GIT_TIMEOUT_MS,
      env: { ...snapshotGitEnv(attributes), ...scope.env },
      onToken(token) {
        if (field === 0) relativePath = token;
        else if (field === 1) attribute = token;
        else if (
          isTransformingAttributeValue(attribute, token, ambiguousFilterDrivers)
        ) {
          throw new TransformingAttributeFound(relativePath, attribute);
        }
        field = (field + 1) % 3;
      },
      validateComplete() {
        if (field !== 0) {
          throw new Error(
            'Archived Git attribute check returned an incomplete record.',
          );
        }
      },
    });
  } catch (error) {
    if (error instanceof TransformingAttributeFound) return error;
    throw error;
  }
  return undefined;
}

export async function resolveEmptyTreeId(repoPath: string): Promise<string> {
  const tree = await runGitCommandText({
    repoPath,
    gitArgs: ['hash-object', '-t', 'tree', '--stdin'],
    env: archiveGitEnv(),
    input: '',
  });
  if (!GIT_OBJECT_ID_RE.test(tree)) {
    throw new Error('Git returned an invalid empty tree id.');
  }
  return tree;
}

async function resolveSnapshotAttributeSupport(
  repoPath: string,
  snapshotPaths: Buffer,
  mode: WorktreeSnapshotAttributeMode,
): Promise<WorktreeSnapshotSupport> {
  let inTree: TransformingAttributeFound | undefined;
  if (mode === 'legacy' || mode === 'negotiate') {
    inTree = await findTransformingAttribute(repoPath, snapshotPaths, {});
    if (!inTree) return { attributes: {} };
    if (mode === 'legacy') {
      throw worktreeSnapshotRefusal(
        GIT_CAPTURE_TRANSFORMING_ATTRIBUTE,
        `Cannot archive a worktree with a ${describeTransformingAttribute(inTree.attribute)}: ${inTree.relativePath}`,
      );
    }
  }
  const banner = await runGit(repoPath, ['--version']);
  if (!gitVersionSupportsAttributeSource(banner)) {
    const version = parseGitVersionNumbers(banner)?.join('.') ?? 'unknown';
    const minimum = GIT_ATTRIBUTE_SOURCE_MIN_VERSION.slice(0, 2).join('.');
    throw worktreeSnapshotRefusal(
      GIT_CAPTURE_TRANSFORMING_ATTRIBUTE,
      inTree
        ? `Cannot archive a worktree with a ${describeTransformingAttribute(inTree.attribute)} on Git ${version}; Git ${minimum} or later is required: ${inTree.relativePath}`
        : `Cannot verify an archive that ignores in-tree Git attributes on Git ${version}; Git ${minimum} or later is required.`,
    );
  }
  const attributes = { attributeSource: await resolveEmptyTreeId(repoPath) };
  const headPaths = (await hasHeadCommit(repoPath))
    ? await listTreePaths(repoPath, ['HEAD'])
    : Buffer.alloc(0);
  const external = await findTransformingAttribute(
    repoPath,
    Buffer.concat([snapshotPaths, headPaths]),
    attributes,
  );
  if (external) {
    throw worktreeSnapshotRefusal(
      GIT_CAPTURE_EXTERNAL_TRANSFORMING_ATTRIBUTE,
      `Cannot archive a worktree with a ${describeTransformingAttribute(external.attribute)} set outside the repository: ${external.relativePath}`,
    );
  }
  return { attributePolicy: 'ignore-in-tree-attributes', attributes };
}

function splitNulRecords(listing: Buffer): Buffer[] {
  const records: Buffer[] = [];
  let start = 0;
  for (
    let end = listing.indexOf(0);
    end !== -1;
    end = listing.indexOf(0, start)
  ) {
    if (end > start) records.push(listing.subarray(start, end));
    start = end + 1;
  }
  if (start < listing.length) records.push(listing.subarray(start));
  return records;
}

function workingTreeFsPath(
  repoPath: string,
  relativePath: Buffer,
  ...segments: string[]
): string | Buffer {
  const decoded = relativePath.toString('utf8');
  if (Buffer.from(decoded, 'utf8').equals(relativePath)) {
    return join(repoPath, decoded, ...segments);
  }
  return Buffer.concat([
    Buffer.from(repoPath),
    ...[relativePath, ...segments].map((segment) =>
      Buffer.concat([Buffer.from(sep), Buffer.from(segment)]),
    ),
  ]);
}

async function gitMetadataExists(filePath: string | Buffer): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (
      isErrnoException(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      return false;
    }
    throw error;
  }
}

async function assertNoNestedGitRepositoriesInTrackedPaths(
  repoPath: string,
  trackedPaths: Buffer,
): Promise<void> {
  const ancestors = new Map<string, Buffer>();
  for (const relativePath of splitNulRecords(trackedPaths)) {
    for (
      let slash = relativePath.lastIndexOf(0x2f);
      slash > 0;
      slash = relativePath.lastIndexOf(0x2f, slash - 1)
    ) {
      const parent = relativePath.subarray(0, slash);
      const key = parent.toString('latin1');
      if (ancestors.has(key)) break;
      ancestors.set(key, parent);
    }
  }

  for (const relativePath of ancestors.values()) {
    const hasGitMetadata = await gitMetadataExists(
      workingTreeFsPath(repoPath, relativePath, '.git'),
    );
    if (hasGitMetadata) {
      throw worktreeSnapshotRefusal(
        GIT_CAPTURE_NESTED_REPOSITORY,
        `Cannot archive an embedded Git repository containing outer-repository files: ${relativePath.toString('utf8')}`,
      );
    }
  }
}

class SubmoduleChangeFound extends Error {
  public constructor() {
    super('Submodule change found.');
  }
}

function isUndecodablePath(relativePath: string): boolean {
  return relativePath.includes('\uFFFD');
}

function reportsDirtySubmodule(porcelainV2: string): boolean {
  return porcelainV2.split('\0').some((line) => {
    if (!line.startsWith('1 ') && !line.startsWith('2 ')) return false;
    const submodule = line.split(' ', 4)[2];
    return (
      submodule?.startsWith('S') === true &&
      (submodule[2] !== '.' || submodule[3] !== '.')
    );
  });
}

const SHOW_SUBMODULE_UNTRACKED_FILES = [
  '-c',
  'status.showUntrackedFiles=normal',
];

const UNTRUSTED_SUBMODULE_STATUS_CONFIG = [
  ...SHOW_SUBMODULE_UNTRACKED_FILES,
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  '-c',
  `core.hooksPath=${devNull}`,
];

async function hasSymlinkComponent(
  root: string,
  relativePath: string,
): Promise<boolean> {
  let current = root;
  for (const component of relativePath.split('/')) {
    current = join(current, component);
    try {
      if ((await lstat(current)).isSymbolicLink()) return true;
    } catch (error) {
      if (
        isErrnoException(error) &&
        (error.code === 'ENOENT' || error.code === 'ENOTDIR')
      ) {
        return false;
      }
      throw error;
    }
  }
  return false;
}

async function hasDirtySubmodule(repoPath: string): Promise<boolean> {
  const submodulePaths: string[] = [];
  await streamGitNulTokens({
    repoPath,
    gitArgs: ['ls-files', '--stage', '-z'],
    operation: 'submodule check',
    timeoutMs: GIT_TIMEOUT_MS,
    env: archiveGitEnv(),
    onToken(entry) {
      if (!entry.startsWith('160000 ')) return;
      const relativePath = entry.slice(entry.indexOf('\t') + 1);
      if (isUndecodablePath(relativePath)) {
        throw worktreeSnapshotRefusal(
          GIT_CAPTURE_DIRTY_SUBMODULE,
          'Cannot archive a worktree with a submodule whose path is not UTF-8.',
        );
      }
      submodulePaths.push(relativePath);
    },
  });
  for (const relativePath of submodulePaths) {
    if (await hasSymlinkComponent(repoPath, relativePath)) {
      throw worktreeSnapshotRefusal(
        GIT_CAPTURE_DIRTY_SUBMODULE,
        'Cannot archive a worktree with a submodule reached through a symbolic link.',
      );
    }
    const submodulePath = join(repoPath, relativePath);
    if (!(await gitMetadataExists(join(submodulePath, '.git')))) continue;
    try {
      await streamGitNulTokens({
        repoPath: submodulePath,
        gitArgs: [
          ...UNTRUSTED_SUBMODULE_STATUS_CONFIG,
          'status',
          '--porcelain=v2',
          '-z',
          '--untracked-files=normal',
        ],
        operation: 'submodule check',
        timeoutMs: GIT_TIMEOUT_MS,
        env: { ...archiveGitEnv(), GIT_OPTIONAL_LOCKS: '0' },
        onToken(record) {
          if (/^[12u?] /.test(record)) throw new SubmoduleChangeFound();
        },
      });
    } catch (error) {
      if (error instanceof SubmoduleChangeFound) return true;
      throw error;
    }
  }
  return false;
}

async function hasHeadCommit(repoPath: string): Promise<boolean> {
  try {
    await runGit(repoPath, ['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

export async function captureHeadCommitSha(
  repoPath: string,
): Promise<string | undefined> {
  try {
    const sha = await runGit(repoPath, ['rev-parse', '--verify', 'HEAD']);
    return sha.length > 0 ? sha : undefined;
  } catch {
    return undefined;
  }
}

export async function captureIndexTreeSha(
  repoPath: string,
  attributes: GitSnapshotAttributeOptions = {},
): Promise<string> {
  return runGit(repoPath, ['write-tree'], attributes);
}

export async function assertWorktreeSnapshotSupported(
  repoPath: string,
  mode: WorktreeSnapshotAttributeMode = 'legacy',
): Promise<WorktreeSnapshotSupport> {
  const [unmerged, untracked, trackedPaths, snapshotPaths] = await Promise.all([
    runGit(repoPath, ['ls-files', '--unmerged', '-z']),
    runGitPathBytes(repoPath, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
    ]),
    runGitPathBytes(repoPath, ['ls-files', '--cached', '-z']),
    runGitPathBytes(repoPath, [
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
    ]),
  ]);
  const conflicts = (): Error =>
    worktreeSnapshotRefusal(
      GIT_CAPTURE_CONFLICTS,
      'Cannot archive a worktree with unresolved conflicts.',
    );
  if (unmerged.length > 0) throw conflicts();
  const support = await resolveSnapshotAttributeSupport(
    repoPath,
    snapshotPaths,
    mode,
  );
  const ignoreSubmodules =
    support.attributes.attributeSource === undefined
      ? '--ignore-submodules=none'
      : '--ignore-submodules=dirty';
  const [porcelainV1, porcelainV2] = await Promise.all([
    runCoalescedGitStatus(
      repoPath,
      [
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=no',
        ignoreSubmodules,
      ],
      { attributes: support.attributes, ttlMs: 0, fresh: true, trim: false },
    ),
    runCoalescedGitStatus(
      repoPath,
      [
        ...SHOW_SUBMODULE_UNTRACKED_FILES,
        'status',
        '--porcelain=v2',
        '-z',
        '--untracked-files=no',
        ignoreSubmodules,
      ],
      { attributes: support.attributes, ttlMs: 0, fresh: true, trim: false },
    ),
  ]);

  if (porcelainV2.split('\0').some((line) => line.startsWith('u '))) {
    throw conflicts();
  }

  const hasIntentToAddV1 = porcelainV1
    .split('\0')
    .some((line) => line.startsWith(' A '));
  const hasIntentToAddV2 = porcelainV2
    .split('\0')
    .some((line) => /^(?:1|2) \.A /.test(line));
  if (hasIntentToAddV1 || hasIntentToAddV2) {
    throw worktreeSnapshotRefusal(
      GIT_CAPTURE_INTENT_TO_ADD,
      'Cannot archive files marked intent-to-add. Stage or unstage them first.',
    );
  }

  if (
    support.attributes.attributeSource === undefined
      ? reportsDirtySubmodule(porcelainV2)
      : await hasDirtySubmodule(repoPath)
  ) {
    throw worktreeSnapshotRefusal(
      GIT_CAPTURE_DIRTY_SUBMODULE,
      'Cannot archive a worktree with dirty nested submodules.',
    );
  }

  for (const relativePath of splitNulRecords(untracked)) {
    const isDirectory = await lstat(workingTreeFsPath(repoPath, relativePath))
      .then((info) => info.isDirectory())
      .catch(() => false);
    if (!isDirectory) continue;
    const hasGitMetadata = await gitMetadataExists(
      workingTreeFsPath(repoPath, relativePath, '.git'),
    );
    if (hasGitMetadata) {
      throw worktreeSnapshotRefusal(
        GIT_CAPTURE_NESTED_REPOSITORY,
        `Cannot archive an untracked nested Git repository: ${relativePath.toString('utf8')}`,
      );
    }
  }

  await assertNoNestedGitRepositoriesInTrackedPaths(repoPath, trackedPaths);
  return support;
}

export async function createSnapshotCommit(args: {
  repoPath: string;
  treeSha: string;
  parentCommit: string;
  message: string;
}): Promise<string> {
  const fixedIdentityEnv: NodeJS.ProcessEnv = {
    ...archiveGitEnv(),
    GIT_AUTHOR_NAME: 'Archived Worktree Snapshot',
    GIT_AUTHOR_EMAIL: 'snapshot@invalid.local',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'Archived Worktree Snapshot',
    GIT_COMMITTER_EMAIL: 'snapshot@invalid.local',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  return runGitWithEnv(
    args.repoPath,
    [
      '-c',
      'commit.gpgSign=false',
      'commit-tree',
      args.treeSha,
      '-p',
      args.parentCommit,
      '-m',
      args.message,
    ],
    fixedIdentityEnv,
  );
}

export async function assertGitObject(
  repoPath: string,
  oid: string,
  expectedType: 'blob' | 'tree' | 'commit' | 'tag',
): Promise<void> {
  if (!GIT_OBJECT_ID_RE.test(oid)) {
    throw new Error(`Invalid Git object id: ${oid}`);
  }
  const actualType = await runGit(repoPath, ['cat-file', '-t', oid]).catch(
    () => '',
  );
  if (actualType !== expectedType) {
    throw new Error(
      `Archived Git object ${oid} is missing or is not a ${expectedType}.`,
    );
  }
}

async function rewriteCheckoutForAttributes(
  repoPath: string,
  attributes: GitSnapshotAttributeOptions,
): Promise<void> {
  if (attributes.attributeSource === undefined) return;
  await runGit(
    repoPath,
    [...getBytePreservingGitConfig(), 'read-tree', '--empty'],
    attributes,
  );
  await runGit(
    repoPath,
    [...getBytePreservingGitConfig(), 'reset', '--hard', 'HEAD'],
    attributes,
  );
}

async function installIndexWithoutStatData(
  repoPath: string,
  treeish: string,
  attributes: GitSnapshotAttributeOptions,
): Promise<void> {
  await runGit(
    repoPath,
    [...getBytePreservingGitConfig(), 'read-tree', '--empty'],
    attributes,
  );
  await runGit(
    repoPath,
    [...getBytePreservingGitConfig(), 'read-tree', treeish],
    attributes,
  );
}

export async function resolveTreeId(
  repoPath: string,
  treeish: string,
  scope: GitCommandScope = UNSCOPED,
): Promise<string | undefined> {
  try {
    return await runGitWithEnv(
      repoPath,
      [
        ...scope.config,
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        `${treeish}^{tree}`,
      ],
      { ...snapshotGitEnv(), ...scope.env },
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === 'Git command exited with code 1.'
    )
      return undefined;
    throw error;
  }
}

export async function refExists(
  repoPath: string,
  ref: string,
  scope: GitCommandScope = UNSCOPED,
): Promise<boolean> {
  try {
    await runGitWithEnv(
      repoPath,
      [...scope.config, 'show-ref', '--verify', '--quiet', '--', ref],
      { ...snapshotGitEnv(), ...scope.env },
    );
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === 'Git command exited with code 1.'
    )
      return false;
    throw error;
  }
}

async function listTreePaths(
  repoPath: string,
  treeishes: readonly string[],
  scope: GitCommandScope = UNSCOPED,
): Promise<Buffer> {
  const paths = new Set<string>();
  for (const treeish of new Set(treeishes)) {
    const listed = await runGitPathBytes(
      repoPath,
      [
        'ls-tree',
        '-r',
        '-z',
        '--name-only',
        '--full-tree',
        '--end-of-options',
        treeish,
      ],
      scope,
    );
    for (const path of listed.toString('latin1').split('\0'))
      if (path) paths.add(path);
  }
  return Buffer.from(
    Array.from(paths, (path) => `${path}\0`).join(''),
    'latin1',
  );
}

export async function assertNoExternalTransformingAttributeInTrees(
  repoPath: string,
  treeishes: readonly string[],
  attributeSource: string,
  scope: GitCommandScope = UNSCOPED,
): Promise<void> {
  const external = await findTransformingAttribute(
    repoPath,
    await listTreePaths(repoPath, treeishes, scope),
    { attributeSource },
    scope,
  );
  if (external) {
    throw worktreeSnapshotRefusal(
      GIT_CAPTURE_EXTERNAL_TRANSFORMING_ATTRIBUTE,
      `Cannot restore an archive with a ${describeTransformingAttribute(external.attribute)} now set outside the repository: ${external.relativePath}`,
    );
  }
}

export async function resolveRestoreAttributeSource(
  referenceRepoPath: string,
  snapshot: {
    headCommit: string;
    indexSnapshotCommit: string;
    worktreeSnapshotCommit: string;
  },
): Promise<string> {
  const commits = [
    snapshot.headCommit,
    snapshot.indexSnapshotCommit,
    snapshot.worktreeSnapshotCommit,
  ];
  for (const commit of commits)
    await assertGitObject(referenceRepoPath, commit, 'commit');
  const banner = await runGit(referenceRepoPath, ['--version']);
  if (!gitVersionSupportsAttributeSource(banner)) {
    const version = parseGitVersionNumbers(banner)?.join('.') ?? 'unknown';
    throw worktreeSnapshotRefusal(
      GIT_CAPTURE_TRANSFORMING_ATTRIBUTE,
      `Cannot restore an archive that ignores in-tree Git attributes on Git ${version}; Git ${GIT_ATTRIBUTE_SOURCE_MIN_VERSION.slice(0, 2).join('.')} or later is required.`,
    );
  }
  const attributeSource = await resolveEmptyTreeId(referenceRepoPath);
  await assertNoExternalTransformingAttributeInTrees(
    referenceRepoPath,
    commits,
    attributeSource,
  );
  return attributeSource;
}

export async function restoreIndexAndWorkingTreeSnapshot(args: {
  repoPath: string;
  headCommit: string;
  indexSnapshotCommit: string;
  worktreeSnapshotCommit: string;
  preserveDescendantHead?: boolean;
  attributes?: GitSnapshotAttributeOptions;
}): Promise<void> {
  const attributes = args.attributes ?? {};
  invalidateGitStatusCache(args.repoPath);
  try {
    await Promise.all([
      assertGitObject(args.repoPath, args.headCommit, 'commit'),
      assertGitObject(args.repoPath, args.indexSnapshotCommit, 'commit'),
      assertGitObject(args.repoPath, args.worktreeSnapshotCommit, 'commit'),
    ]);
    if (attributes.attributeSource !== undefined) {
      await assertNoExternalTransformingAttributeInTrees(
        args.repoPath,
        [
          'HEAD',
          args.headCommit,
          args.indexSnapshotCommit,
          args.worktreeSnapshotCommit,
        ],
        attributes.attributeSource,
      );
    }
    if (args.preserveDescendantHead) {
      const currentHead = await runGit(args.repoPath, ['rev-parse', 'HEAD']);
      const mergeBase = await runGit(args.repoPath, [
        'merge-base',
        args.headCommit,
        currentHead,
      ]);
      if (mergeBase !== args.headCommit) {
        throw new Error(
          `Local branch no longer contains archived commit ${args.headCommit.slice(0, 8)}.`,
        );
      }
      if (currentHead !== args.headCommit) {
        if (attributes.attributeSource !== undefined)
          throw worktreeSnapshotRefusal(
            GIT_CAPTURE_TRANSFORMING_ATTRIBUTE,
            `Cannot restore an archive that ignores in-tree Git attributes onto a branch that moved past archived commit ${args.headCommit.slice(0, 8)}.`,
          );
        let restoredIndexTree = `${currentHead}^{tree}`;
        if (args.indexSnapshotCommit !== args.headCommit) {
          await runGit(args.repoPath, [
            ...getBytePreservingGitConfig(),
            'cherry-pick',
            '--no-commit',
            args.indexSnapshotCommit,
          ]);
          restoredIndexTree = await runGit(args.repoPath, ['write-tree']);
        }
        if (args.worktreeSnapshotCommit !== args.indexSnapshotCommit) {
          await runGit(args.repoPath, [
            ...getBytePreservingGitConfig(),
            'cherry-pick',
            '--no-commit',
            args.worktreeSnapshotCommit,
          ]);
          await runGit(args.repoPath, [
            ...getBytePreservingGitConfig(),
            'read-tree',
            '--reset',
            restoredIndexTree,
          ]);
        }
        return;
      }
    }

    await rewriteCheckoutForAttributes(args.repoPath, attributes);
    await runGit(
      args.repoPath,
      [...getBytePreservingGitConfig(), 'reset', '--hard', args.headCommit],
      attributes,
    );
    await runGit(
      args.repoPath,
      [
        ...getBytePreservingGitConfig(),
        'read-tree',
        '--reset',
        '-u',
        args.worktreeSnapshotCommit,
      ],
      attributes,
    );
    if (attributes.attributeSource !== undefined) {
      await installIndexWithoutStatData(
        args.repoPath,
        args.indexSnapshotCommit,
        attributes,
      );
      return;
    }
    await runGit(
      args.repoPath,
      [
        ...getBytePreservingGitConfig(),
        'read-tree',
        '--reset',
        args.indexSnapshotCommit,
      ],
      attributes,
    );
  } finally {
    invalidateGitStatusCache(args.repoPath);
  }
}

async function getGitDir(repoPath: string): Promise<string> {
  const gitDir = await runGit(repoPath, ['rev-parse', '--git-dir']);
  return isAbsolute(gitDir) ? gitDir : join(repoPath, gitDir);
}

async function getGitPath(repoPath: string, gitPath: string): Promise<string> {
  const resolvedPath = await runGit(repoPath, [
    'rev-parse',
    '--git-path',
    gitPath,
  ]);
  return isAbsolute(resolvedPath) ? resolvedPath : join(repoPath, resolvedPath);
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function cleanupTempIndex(indexPath: string): Promise<void> {
  await Promise.all([
    unlink(indexPath).catch(() => undefined),
    unlink(`${indexPath}.lock`).catch(() => undefined),
  ]);
}

function parseCleanWorkingTreeHeadOid(
  porcelainV2BranchZ: string,
): string | null {
  let headOid: string | null = null;
  for (const record of porcelainV2BranchZ.split('\0')) {
    if (record.length === 0) continue;
    if (!record.startsWith('# ')) {
      return null;
    }
    if (record.startsWith('# branch.oid ')) {
      const candidate = record.slice('# branch.oid '.length);
      if (GIT_OBJECT_ID_RE.test(candidate)) {
        headOid = candidate;
      }
    }
  }
  return headOid;
}

async function probeCleanWorkingTreeHeadOid(
  repoPath: string,
): Promise<string | null> {
  try {
    const output = await runCoalescedGitStatus(
      repoPath,
      [...getBytePreservingGitConfig(), ...CLEAN_WORKING_TREE_STATUS_ARGS],
      {
        env: { ...archiveGitEnv(), GIT_OPTIONAL_LOCKS: '0' },
        ttlMs: 0,
        fresh: true,
        trim: false,
      },
    );
    return parseCleanWorkingTreeHeadOid(output);
  } catch (error: unknown) {
    if (gitTreeSnapshotRuntime.signal?.aborted) {
      throw error;
    }
    return null;
  }
}

async function readIndexStatFingerprint(
  indexPath: string,
): Promise<string | null> {
  try {
    const info = await stat(indexPath, { bigint: true });
    return `${String(info.dev)}:${String(info.ino)}:${String(info.size)}:${String(info.mtimeNs)}:${String(info.ctimeNs)}`;
  } catch {
    return null;
  }
}

async function resolveHeadCommitAndTree(
  repoPath: string,
): Promise<{ headOid: string; headTreeSha: string } | null> {
  try {
    const output = await runGit(repoPath, [
      'rev-parse',
      'HEAD^{commit}',
      'HEAD^{tree}',
    ]);
    const lines = output.split(/\r?\n/);
    const headOid = lines[0]?.trim() ?? '';
    const headTreeSha = lines[1]?.trim() ?? '';
    if (GIT_OBJECT_ID_RE.test(headOid) && GIT_OBJECT_ID_RE.test(headTreeSha)) {
      return { headOid, headTreeSha };
    }
    return null;
  } catch (error: unknown) {
    if (gitTreeSnapshotRuntime.signal?.aborted) {
      throw error;
    }
    return null;
  }
}

function recordCleanSnapshot(
  normalizedRepoPath: string,
  entry: CleanSnapshotEntry,
): void {
  if (
    !lastCleanSnapshots.has(normalizedRepoPath) &&
    lastCleanSnapshots.size >= CLEAN_SNAPSHOT_CACHE_MAX_ENTRIES
  ) {
    const oldestKey = lastCleanSnapshots.keys().next().value;
    if (oldestKey !== undefined) {
      lastCleanSnapshots.delete(oldestKey);
    }
  }
  lastCleanSnapshots.set(normalizedRepoPath, entry);
}

export async function captureWorkingTreeSha(
  repoPath: string,
  attributes: GitSnapshotAttributeOptions = {},
): Promise<string> {
  const normalizedRepoPath = normalizeRepoCachePath(repoPath);
  const canUseCleanFastPath = attributes.attributeSource === undefined;
  const generationBefore = getRepoGenerationKey(normalizedRepoPath);

  if (canUseCleanFastPath) {
    const cached = lastCleanSnapshots.get(normalizedRepoPath);
    if (cached) {
      if (cached.generation === generationBefore) {
        const [cleanHeadOid, currentIndexFp] = await Promise.all([
          probeCleanWorkingTreeHeadOid(repoPath),
          readIndexStatFingerprint(cached.indexPath),
        ]);
        if (
          cleanHeadOid !== null &&
          cleanHeadOid === cached.headOid &&
          currentIndexFp !== null &&
          currentIndexFp === cached.indexFingerprint &&
          getRepoGenerationKey(normalizedRepoPath) === generationBefore
        ) {
          return cached.treeSha;
        }
      }
      lastCleanSnapshots.delete(normalizedRepoPath);
    }
  }

  const indexPath = join(tmpdir(), `canopy-idx-${randomUUID()}`);
  const [gitDir, repoIndexPath] = await Promise.all([
    getGitDir(repoPath),
    getGitPath(repoPath, 'index'),
  ]);
  const env = buildGitEnv(indexPath, repoPath, gitDir, attributes);

  try {
    let absentSkipWorktreePaths: string[] = [];
    let indexFpBefore: string | null = null;
    let canRecordCleanSnapshot = false;
    if (await pathExists(repoIndexPath)) {
      if (canUseCleanFastPath) {
        indexFpBefore = await readIndexStatFingerprint(repoIndexPath);
        canRecordCleanSnapshot = indexFpBefore !== null;
      }
      const sourceIndex = await stat(repoIndexPath);
      await copyFile(repoIndexPath, indexPath);
      await utimes(indexPath, sourceIndex.atime, sourceIndex.mtime);
      const unmergedEntries = await runGitWithEnv(
        repoPath,
        ['ls-files', '--unmerged'],
        env,
      );
      if (unmergedEntries.length > 0) {
        canRecordCleanSnapshot = false;
        await runGitWithEnv(
          repoPath,
          [...getBytePreservingGitConfig(), 'read-tree', 'HEAD'],
          env,
        );
      } else {
        const flagResult = await clearWorktreeOnlyIndexFlags(repoPath, env);
        absentSkipWorktreePaths = flagResult.absentSkipWorktreePaths;
        if (flagResult.hadWorktreeOnlyFlags) {
          canRecordCleanSnapshot = false;
        }
        const autocrlf = await runGitWithEnv(
          repoPath,
          ['config', '--default', 'false', '--get', 'core.autocrlf'],
          env,
        );
        if (
          autocrlf === 'true' ||
          autocrlf === 'input' ||
          attributes.attributeSource !== undefined
        ) {
          canRecordCleanSnapshot = false;
          const indexTree = await runGitWithEnv(repoPath, ['write-tree'], env);
          await unlink(indexPath);
          await runGitWithEnv(
            repoPath,
            [...getBytePreservingGitConfig(), 'read-tree', indexTree],
            env,
          );
        }
      }
    } else if (await hasHeadCommit(repoPath)) {
      await runGitWithEnv(
        repoPath,
        [...getBytePreservingGitConfig(), 'read-tree', 'HEAD'],
        env,
      );
    } else {
      await runGitWithEnv(
        repoPath,
        [...getBytePreservingGitConfig(), 'read-tree', '--empty'],
        env,
      );
    }

    await runGitWithEnvAndInput(
      repoPath,
      [
        ...getBytePreservingGitConfig(),
        'add',
        '--all',
        '--sparse',
        '--pathspec-from-file=-',
        '--pathspec-file-nul',
      ],
      env,
      `${[
        '.',
        ...absentSkipWorktreePaths.map((path) => `:(exclude,literal)${path}`),
      ].join('\0')}\0`,
    );
    const treeSha = await runGitWithEnv(repoPath, ['write-tree'], env);

    if (
      canRecordCleanSnapshot &&
      indexFpBefore !== null &&
      getRepoGenerationKey(normalizedRepoPath) === generationBefore
    ) {
      const [headInfo, indexFpAfter] = await Promise.all([
        resolveHeadCommitAndTree(repoPath),
        readIndexStatFingerprint(repoIndexPath),
      ]);
      if (
        headInfo !== null &&
        headInfo.headTreeSha === treeSha &&
        indexFpAfter === indexFpBefore &&
        getRepoGenerationKey(normalizedRepoPath) === generationBefore
      ) {
        recordCleanSnapshot(normalizedRepoPath, {
          headOid: headInfo.headOid,
          treeSha,
          indexPath: repoIndexPath,
          indexFingerprint: indexFpAfter,
          generation: generationBefore,
        });
      }
    }

    return treeSha;
  } finally {
    await cleanupTempIndex(indexPath);
  }
}

export async function assertCapturedFilesUnchanged(
  repoPath: string,
  capturedTree: string,
  mode: WorktreeSnapshotAttributeMode,
): Promise<ReadonlySet<string>> {
  const paths = await listTreePaths(repoPath, [capturedTree]);
  const { attributes } = await resolveSnapshotAttributeSupport(
    repoPath,
    paths,
    mode,
  );
  const indexPath = join(tmpdir(), `canopy-idx-${randomUUID()}`);
  const env = buildGitEnv(
    indexPath,
    repoPath,
    await getGitDir(repoPath),
    attributes,
  );
  try {
    await runGitWithEnv(
      repoPath,
      [
        ...getBytePreservingGitConfig(),
        'read-tree',
        '--no-sparse-checkout',
        capturedTree,
      ],
      env,
    );
    await runGitWithEnv(
      repoPath,
      [
        ...getBytePreservingGitConfig(),
        'update-index',
        '--ignore-missing',
        '--refresh',
      ],
      env,
    );
  } finally {
    await cleanupTempIndex(indexPath);
  }
  return new Set(paths.toString('latin1').split('\0').filter(Boolean));
}

interface CheckoutEntry {
  path: string;
  info: BigIntStats;
}

function checkoutFsPath(rootPath: string, path: string): string | Buffer {
  return path === ''
    ? rootPath
    : workingTreeFsPath(rootPath, Buffer.from(path, 'latin1'));
}

async function* checkoutEntries(
  rootPath: string,
  skip: readonly string[] = [],
): AsyncGenerator<CheckoutEntry> {
  const skipped = new Set(
    skip.map((path) => Buffer.from(path).toString('latin1')),
  );
  const directories = [''];
  for (
    let directory = directories.pop();
    directory !== undefined;
    directory = directories.pop()
  ) {
    const parent = directory;
    const names = await readdir(checkoutFsPath(rootPath, parent), {
      encoding: 'latin1',
    });
    const entries = await Promise.all(
      names
        .map((name) => (parent === '' ? name : `${parent}/${name}`))
        .filter((path) => path !== '.git' && !skipped.has(path))
        .map(async (path) => ({
          path,
          info: await lstat(checkoutFsPath(rootPath, path), { bigint: true }),
        })),
    );
    for (const entry of entries) {
      if (entry.info.isDirectory()) directories.push(entry.path);
      yield entry;
    }
  }
}

const REMOVAL_EVIDENCE_MAX_WALKED = 100_000;
const REMOVAL_EVIDENCE_MAX_ENTRIES = 4_096;
const REMOVAL_EVIDENCE_MAX_HASHED_BYTES = 256 * 1024 * 1024;

export type RemovalEvidence = ReadonlyMap<
  string,
  { identity: string; digest?: string }
>;

function inodeKey(info: BigIntStats): string {
  return `${info.dev}:${info.ino}`;
}

function inodeStateKey(info: BigIntStats): string {
  return `${inodeKey(info)}:${info.ctimeNs}`;
}

function removalIdentity(info: BigIntStats, mode = info.mode): string {
  return `${inodeKey(info)}:${mode}:${info.isFile() ? info.size : ''}`;
}

async function stableFileDigest(
  path: string | Buffer,
  expected: BigIntStats,
): Promise<string | null> {
  const handle = await open(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const unchanged = async (): Promise<boolean> => {
      const info = await handle.stat({ bigint: true });
      return (
        info.isFile() &&
        info.size === expected.size &&
        inodeStateKey(info) === inodeStateKey(expected)
      );
    };
    if (!(await unchanged())) return null;
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (let left = Number(expected.size); left > 0;) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(left, buffer.length),
        null,
      );
      if (bytesRead === 0) return null;
      hash.update(buffer.subarray(0, bytesRead));
      left -= bytesRead;
    }
    return (await unchanged()) ? hash.digest('hex') : null;
  } finally {
    await handle.close();
  }
}

export async function captureRemovalEvidence(args: {
  rootPath: string;
  since: number;
}): Promise<RemovalEvidence> {
  const evidence = new Map<string, { identity: string; digest?: string }>();
  const linked = new Map<string, { info: BigIntStats; paths: string[] }>();
  const owner = process.getuid?.();
  let walked = 0;
  for await (const { path, info } of checkoutEntries(args.rootPath)) {
    walked += 1;
    if (
      walked > REMOVAL_EVIDENCE_MAX_WALKED ||
      evidence.size >= REMOVAL_EVIDENCE_MAX_ENTRIES
    )
      break;
    if (
      info.ctimeMs <= 0 ||
      info.ctimeMs >= args.since ||
      info.mtimeMs >= args.since
    )
      continue;
    if (info.isDirectory()) {
      if (
        owner !== undefined &&
        info.uid === BigInt(owner) &&
        (info.mode & 0o700n) !== 0o700n
      )
        evidence.set(path, {
          identity: removalIdentity(info, info.mode | 0o700n),
        });
    } else if (info.isFile() && info.nlink > 1n) {
      const found = linked.get(inodeKey(info));
      if (found) found.paths.push(path);
      else linked.set(inodeKey(info), { info, paths: [path] });
    }
  }
  let bytesLeft = BigInt(REMOVAL_EVIDENCE_MAX_HASHED_BYTES);
  for (const { info, paths } of linked.values()) {
    const [first] = paths;
    if (
      first === undefined ||
      BigInt(paths.length) !== info.nlink ||
      info.size > bytesLeft ||
      evidence.size + paths.length > REMOVAL_EVIDENCE_MAX_ENTRIES
    )
      continue;
    bytesLeft -= info.size;
    const digest = await stableFileDigest(
      checkoutFsPath(args.rootPath, first),
      info,
    );
    if (digest === null) continue;
    for (const path of paths)
      evidence.set(path, { identity: removalIdentity(info), digest });
  }
  return evidence;
}

export async function findUnchangedSinceRemoval(args: {
  rootPath: string;
  since: number;
  evidence: RemovalEvidence;
}): Promise<ReadonlySet<string>> {
  const unchanged = new Set<string>();
  for (const [path, { identity, digest }] of args.evidence) {
    const file = checkoutFsPath(args.rootPath, path);
    const info = await lstat(file, { bigint: true }).catch((error: unknown) => {
      if (isErrnoException(error) && error.code === 'ENOENT') return null;
      throw error;
    });
    if (
      !info ||
      info.ctimeMs <= 0 ||
      info.ctimeMs < args.since ||
      removalIdentity(info) !== identity
    )
      continue;
    if (digest === undefined || (await stableFileDigest(file, info)) === digest)
      unchanged.add(inodeStateKey(info));
  }
  return unchanged;
}

export async function hasLateFile(args: {
  rootPath: string;
  since: number;
  captured?: { files: ReadonlySet<string>; checkedAt: number };
  unchanged?: ReadonlySet<string>;
  skip?: readonly string[];
}): Promise<boolean> {
  const otherLinks = new Map<string, bigint>();
  for await (const { path, info } of checkoutEntries(
    args.rootPath,
    args.skip,
  )) {
    const changed =
      (info.ctimeMs >= args.since || info.ctimeMs <= 0) &&
      !args.unchanged?.has(inodeStateKey(info));
    const modified = info.mtimeMs >= args.since;
    if (info.isDirectory()) {
      if (changed && !modified) return true;
    } else if (args.captured?.files.has(path)) {
      if (info.ctimeMs >= args.captured.checkedAt) return true;
    } else {
      if (modified || (changed && info.nlink < 2n)) return true;
      if (changed) {
        const file = inodeKey(info);
        otherLinks.set(file, (otherLinks.get(file) ?? info.nlink) - 1n);
      }
    }
  }
  return [...otherLinks.values()].some((links) => links < 1n);
}

export async function diffTreeObjects(
  repoPath: string,
  startTree: string,
  endTree: string,
): Promise<ChangedFileInfo[]> {
  if (gitTreeSnapshotRuntime.signal?.aborted) {
    throw new Error(ARCHIVED_GIT_DIFF_CANCELLED_MESSAGE);
  }
  if (startTree === endTree && GIT_OBJECT_ID_RE.test(startTree)) {
    return [];
  }
  const startTreeRef = `${startTree}^{tree}`;
  const endTreeRef = `${endTree}^{tree}`;

  const [statusOutput, numstatOutput] = await Promise.all([
    runGitWithEnv(
      repoPath,
      [
        'diff',
        '--name-status',
        '--find-renames',
        '--find-copies',
        startTreeRef,
        endTreeRef,
      ],
      { ...process.env },
    ),
    runGitWithEnv(
      repoPath,
      [
        'diff',
        '--numstat',
        '--find-renames',
        '--find-copies',
        startTreeRef,
        endTreeRef,
      ],
      { ...process.env },
    ),
  ]);

  return Array.from(parseDiffOutput(statusOutput, numstatOutput).values());
}

export interface StreamingTreeDiffResult {
  files: ChangedFileInfo[];
  totalCount: number;
  truncated: boolean;
}

function parseNumstatCount(value: string): number {
  return value === '-' ? 0 : Number.parseInt(value, 10) || 0;
}

function mapDiffStatus(statusCode: string): ChangedFileInfo['status'] {
  switch (statusCode[0]) {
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

export async function streamGitNulTokens(args: {
  repoPath: string;
  gitArgs: string[];
  timeoutMs: number;
  onToken: (token: string) => void;
  validateComplete?: () => void;
  signal?: AbortSignal;
  input?: string | Buffer;
  operation?: 'diff' | 'attribute check' | 'submodule check';
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const runtime = gitTreeSnapshotRuntime;
  const signals = [args.signal, runtime.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  if (signals.some((signal) => signal.aborted)) {
    throw new Error(ARCHIVED_GIT_DIFF_CANCELLED_MESSAGE);
  }
  const executable = await runtime.resolveExecutable();
  const operation = `Archived Git ${args.operation ?? 'diff'}`;
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(executable, args.gitArgs, {
      cwd: args.repoPath,
      env: localGitHost().requestEnvironment(args.env ?? archiveGitEnv()),
      detached: runtime.detached ?? false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: localGitHost().operatingSystem() === 'win32',
    });
    let settled = false;
    let spawned = false;
    let terminationError: Error | undefined;
    let stdinError: Error | undefined;
    let carry = '';
    let stderr = '';
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const signal of signals) {
        signal.removeEventListener('abort', onAbort);
      }
      if (error) reject(error);
      else resolvePromise();
    };
    const terminateAfterClose = (error: Error): void => {
      terminationError ??= error;
      if (child.pid && runtime.terminateChild) {
        void runtime.terminateChild(child.pid).catch(() => {
          child.kill('SIGKILL');
        });
      } else {
        child.kill('SIGKILL');
      }
    };
    const onAbort = (): void => {
      terminateAfterClose(new Error(ARCHIVED_GIT_DIFF_CANCELLED_MESSAGE));
    };
    const timer = setTimeout(
      () => {
        terminateAfterClose(new Error(`${operation} timed out.`));
      },
      Math.max(1, args.timeoutMs),
    );
    timer.unref?.();
    for (const signal of signals) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (signals.some((signal) => signal.aborted)) onAbort();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (settled || terminationError) return;
      try {
        const tokens = `${carry}${chunk}`.split('\0');
        carry = tokens.pop() ?? '';
        for (const token of tokens) args.onToken(token);
      } catch (error) {
        terminateAfterClose(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 64 * 1024) {
        stderr += chunk.slice(0, 64 * 1024 - stderr.length);
      }
    });
    child.once('spawn', () => {
      spawned = true;
      if (child.pid) runtime.childStarted?.(child.pid);
    });
    child.on('error', (error) => {
      if (!spawned) {
        finish(terminationError ?? error);
      } else {
        terminationError ??= error;
      }
    });
    child.on('close', (code, signal) => {
      if (child.pid) runtime.childExited?.(child.pid, code, signal);
      if (settled) return;
      if (terminationError) {
        finish(terminationError);
        return;
      }
      if (code !== 0) {
        finish(
          new Error(
            `${operation} failed (${signal ?? String(code)}): ${stderr.trim()}`,
          ),
        );
        return;
      }
      if (carry.length > 0) {
        finish(new Error(`${operation} returned an incomplete record.`));
        return;
      }
      try {
        args.validateComplete?.();
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (stdinError) {
        finish(stdinError);
        return;
      }
      finish();
    });
    child.stdin.on('error', (error) => {
      stdinError ??= error;
      if (!isErrnoException(error) || error.code !== 'EPIPE') {
        terminateAfterClose(error);
      }
    });
    child.stdin.end(args.input);
  });
}

export async function streamArchiveTreeDiff(
  repoPath: string,
  startTree: string,
  endTree: string,
  maxRecords = ARCHIVE_DIFF_MAX_RECORDS,
  signal?: AbortSignal,
): Promise<StreamingTreeDiffResult> {
  if (signal?.aborted) {
    throw new Error(ARCHIVED_GIT_DIFF_CANCELLED_MESSAGE);
  }
  const deadline = Date.now() + ARCHIVE_DIFF_TIMEOUT_MS;
  const baseArgs = [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--find-renames',
    '--find-copies',
    '-z',
    `${startTree}^{tree}`,
    `${endTree}^{tree}`,
  ];
  const files: ChangedFileInfo[] = [];
  let totalCount = 0;
  let statusCode: string | null = null;
  let previousPath: string | null = null;

  await streamGitNulTokens({
    repoPath,
    gitArgs: [...baseArgs.slice(0, 1), '--name-status', ...baseArgs.slice(1)],
    timeoutMs: deadline - Date.now(),
    ...(signal ? { signal } : {}),
    onToken(token) {
      if (statusCode === null) {
        if (!token) return;
        statusCode = token;
        return;
      }
      if (
        (statusCode.startsWith('R') || statusCode.startsWith('C')) &&
        previousPath === null
      ) {
        previousPath = token;
        return;
      }
      totalCount += 1;
      if (files.length < maxRecords) {
        files.push({
          path: token,
          status: mapDiffStatus(statusCode),
          insertions: 0,
          deletions: 0,
          ...(previousPath !== null ? { previousPath } : {}),
        });
      }
      statusCode = null;
      previousPath = null;
    },
  });
  if (statusCode !== null || previousPath !== null) {
    throw new Error('Archived Git name-status output was incomplete.');
  }
  if (signal?.aborted) {
    throw new Error(ARCHIVED_GIT_DIFF_CANCELLED_MESSAGE);
  }

  let numstatCount = 0;
  let pendingCounts: [number, number] | null = null;
  let pendingOldPath: string | null = null;
  const applyNumstat = (
    path: string,
    oldPath: string | undefined,
    counts: [number, number],
  ): void => {
    if (numstatCount < files.length) {
      const record = files[numstatCount];
      if (record.path !== path || record.previousPath !== oldPath) {
        throw new Error(
          'Archived Git diff streams returned different ordering.',
        );
      }
      record.insertions = counts[0];
      record.deletions = counts[1];
    }
    numstatCount += 1;
  };

  await streamGitNulTokens({
    repoPath,
    gitArgs: [...baseArgs.slice(0, 1), '--numstat', ...baseArgs.slice(1)],
    timeoutMs: deadline - Date.now(),
    ...(signal ? { signal } : {}),
    onToken(token) {
      if (pendingCounts !== null) {
        if (pendingOldPath === null) {
          pendingOldPath = token;
          return;
        }
        applyNumstat(token, pendingOldPath, pendingCounts);
        pendingCounts = null;
        pendingOldPath = null;
        return;
      }
      if (!token) return;
      const firstTab = token.indexOf('\t');
      const secondTab = token.indexOf('\t', firstTab + 1);
      if (firstTab < 0 || secondTab < 0) {
        throw new Error('Archived Git numstat output was malformed.');
      }
      const counts: [number, number] = [
        parseNumstatCount(token.slice(0, firstTab)),
        parseNumstatCount(token.slice(firstTab + 1, secondTab)),
      ];
      const path = token.slice(secondTab + 1);
      if (path.length === 0) {
        pendingCounts = counts;
        return;
      }
      applyNumstat(path, undefined, counts);
    },
  });
  if (pendingCounts !== null || pendingOldPath !== null) {
    throw new Error('Archived Git numstat output was incomplete.');
  }
  if (numstatCount !== totalCount) {
    throw new Error(
      'Archived Git diff streams returned different record counts.',
    );
  }

  return {
    files,
    totalCount,
    truncated: totalCount > files.length,
  };
}
