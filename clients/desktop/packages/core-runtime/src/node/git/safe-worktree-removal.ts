import { execFile } from 'node:child_process';
import {
  lstat,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_WORKTREE_DELETE_TIMEOUT_MS = 5 * 60_000;
const MIN_WORKTREE_DELETE_TIMEOUT_MS = 1_000;
const MAX_WORKTREE_DELETE_TIMEOUT_MS = 60 * 60_000;
const TERMINATION_GRACE_MS = 750;
const PROCESS_LIST_TIMEOUT_MS = 5_000;
const POSIX_COMMAND_READ_CONCURRENCY = 16;
const EXIT_CHECK_COUNT = 20;
const EXIT_CHECK_DELAY_MS = 25;
const GIT_PRUNE_TIMEOUT_MS = 30_000;

export type WorktreeProcessCleanupCode =
  | 'WORKTREE_WRITERS_ACTIVE'
  | 'WORKTREE_PROCESSES_ALIVE';

export class WorktreeProcessCleanupError extends Error {
  constructor(
    message: string,
    readonly code: WorktreeProcessCleanupCode = 'WORKTREE_WRITERS_ACTIVE',
  ) {
    super(message);
  }
}

export interface ProcessRow {
  readonly pid: number;
  readonly parentPid: number;
  readonly command: string;
}

export interface WorktreeReparsePointFs {
  readdir(
    directoryPath: string,
    options: { readonly withFileTypes: true },
  ): Promise<readonly { readonly name: string }[]>;
  lstat(entryPath: string): Promise<{
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
  }>;
  rm(
    entryPath: string,
    options: { readonly recursive: true; readonly force: true },
  ): Promise<void>;
}

export interface WorktreeProcessCleanupOps {
  readonly platform: NodeJS.Platform;
  readonly currentPid?: number;
  readonly listProcesses?: () => Promise<readonly ProcessRow[]>;
  readonly protectedPids?: (rows: readonly ProcessRow[]) => ReadonlySet<number>;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  readonly isAlive?: (pid: number) => boolean | Promise<boolean>;
  readonly processIdentity?: (pid: number) => Promise<string | undefined>;
  readonly delay?: (ms: number) => Promise<void>;
  readonly resolveRealPath?: (path: string) => Promise<string>;
}

export interface LinuxRemovalVerificationOps {
  readonly platform: NodeJS.Platform;
  readonly findWriters?: (paths: readonly string[]) => Promise<number[]>;
  readonly delay?: (ms: number) => Promise<void>;
  readonly resolveRealPath?: (path: string) => Promise<string>;
}

export interface SafeWorktreeRemoveResult {
  readonly exitCode: number;
}

export interface WorktreeRemovalCoordinatorOptions {
  readonly platform: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly envPrefixes?: readonly string[];
  readonly timeoutMs?: number;
  readonly removeReparsePoints?: (checkoutPath: string) => Promise<void>;
  readonly terminateProcesses?: (checkoutPath: string) => Promise<number>;
  readonly verifyLinuxRemoval?: <T>(
    checkoutPath: string,
    remove: () => Promise<T>,
  ) => Promise<T>;
  readonly removeDirectoryFallback?: (checkoutPath: string) => Promise<void>;
  readonly onProcessCleanupWarning?: (
    checkoutPath: string,
    error: unknown,
  ) => void;
}

export interface SafeWorktreeRemovalRequest {
  readonly repoPath: string;
  readonly checkoutPath: string;
  readonly parentSignal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fallbackRemoveOnFailure?: boolean;
  readonly runWorktreeRemove: (
    repoPath: string,
    checkoutPath: string,
    signal: AbortSignal,
  ) => Promise<SafeWorktreeRemoveResult>;
  readonly pruneWorktrees?: (
    repoPath: string,
    signal: AbortSignal,
  ) => Promise<unknown>;
}

export interface WorktreeRemovalCoordinator {
  withWorktreeRemovalLock<T>(
    repoPath: string,
    operation: () => Promise<T>,
  ): Promise<T>;
  removeWorktreeCheckout(request: SafeWorktreeRemovalRequest): Promise<void>;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === code
  );
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof Reflect.get(error, 'code') === 'string'
  );
}

/**
 * Refuses option-like or NUL-containing worktree paths so no Git subcommand
 * can interpret a checkout path as a CLI flag.
 */
export function refuseOptionLikeWorktreePath(worktreePath: string): void {
  const trimmed = worktreePath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith('-') ||
    worktreePath.startsWith('-') ||
    worktreePath.includes('\0')
  ) {
    throw new Error(`Invalid worktree checkout path: ${worktreePath}`);
  }
}

/**
 * Resolves the worktree delete timeout from the first configured brand
 * `<PREFIX>_WORKTREE_DELETE_TIMEOUT_MS` variable within `[1s, 60m]`,
 * defaulting to 5 minutes (`DEFAULT_WORKTREE_DELETE_TIMEOUT_MS`).
 */
export function getWorktreeDeleteTimeoutMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
  envPrefixes: readonly string[] = [],
): number {
  let configured: string | undefined;
  for (const prefix of envPrefixes) {
    const value = env[`${prefix}_WORKTREE_DELETE_TIMEOUT_MS`];
    if (typeof value === 'string' && value.trim().length > 0) {
      configured = value.trim();
      break;
    }
  }
  if (configured === undefined) return DEFAULT_WORKTREE_DELETE_TIMEOUT_MS;

  const timeoutMs = Number(configured);
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < MIN_WORKTREE_DELETE_TIMEOUT_MS ||
    timeoutMs > MAX_WORKTREE_DELETE_TIMEOUT_MS
  ) {
    return DEFAULT_WORKTREE_DELETE_TIMEOUT_MS;
  }
  return timeoutMs;
}

const defaultReparsePointFs: WorktreeReparsePointFs = {
  readdir: (directoryPath, options) => readdir(directoryPath, options),
  lstat: (entryPath) => lstat(entryPath),
  rm: (entryPath, options) => rm(entryPath, options),
};

/**
 * Removes symlinks and NTFS directory junctions under `directoryPath` on
 * Windows without following them. Git for Windows follows directory junctions
 * during `git worktree remove --force`, which can delete external targets
 * such as a shared pnpm store unless reparse points are stripped first.
 */
export async function removeWindowsWorktreeReparsePoints(
  directoryPath: string,
  options: {
    readonly platform: NodeJS.Platform;
    readonly fs?: WorktreeReparsePointFs;
  },
): Promise<void> {
  if (options.platform !== 'win32') return;

  const fsOps = options.fs ?? defaultReparsePointFs;
  let entries: readonly { readonly name: string }[];
  try {
    entries = await fsOps.readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return;
    throw error;
  }

  for (const entry of entries) {
    const entryPath = join(directoryPath, entry.name);
    let entryStat: { isSymbolicLink(): boolean; isDirectory(): boolean };
    try {
      entryStat = await fsOps.lstat(entryPath);
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) continue;
      throw error;
    }

    if (entryStat.isSymbolicLink()) {
      await fsOps.rm(entryPath, { recursive: true, force: true });
    } else if (entryStat.isDirectory()) {
      await removeWindowsWorktreeReparsePoints(entryPath, options);
    }
  }
}

function buildWindowsProcessListScript(): string {
  return [
    'Get-CimInstance Win32_Process | ForEach-Object {',
    '  $command = [string]$_.CommandLine -replace "`r|`n|`t", " "',
    '  Write-Output ("{0}`t{1}`t{2}" -f $_.ProcessId, $_.ParentProcessId, $command)',
    '}',
  ].join('\n');
}

async function readPosixProcessRows(
  pidOutput: string,
  readProcess: (pid: number) => Promise<string>,
): Promise<ProcessRow[]> {
  const pids = pidOutput
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^\d+$/.test(line))
    .map(Number);
  const rows: Array<ProcessRow | undefined> = pids.map(() => undefined);
  let nextIndex = 0;

  const readNext = async (): Promise<void> => {
    while (nextIndex < pids.length) {
      const index = nextIndex;
      nextIndex += 1;
      const expectedPid = pids[index];
      try {
        const output = await readProcess(expectedPid);
        const lineEnd = output.search(/[\r\n]/);
        const firstLine = lineEnd >= 0 ? output.slice(0, lineEnd) : output;
        const continuation =
          lineEnd >= 0 ? output.slice(lineEnd).replace(/^[\r\n]+/, '') : '';
        const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(firstLine);
        if (!match || Number(match[1]) !== expectedPid) continue;
        const command = `${match[3]} ${continuation}`
          .replace(/[\r\n\t]+/g, ' ')
          .trim();
        rows[index] = {
          pid: expectedPid,
          parentPid: Number(match[2]),
          command,
        };
      } catch {
        // Process exited between PID snapshot and command read.
      }
    }
  };

  const workerCount = Math.min(POSIX_COMMAND_READ_CONCURRENCY, pids.length);
  await Promise.all(Array.from({ length: workerCount }, () => readNext()));
  return rows.filter((row): row is ProcessRow => row !== undefined);
}

async function listSystemProcesses(
  platform: NodeJS.Platform,
): Promise<ProcessRow[]> {
  if (platform === 'win32') {
    const script = buildWindowsProcessListScript();
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        windowsHide: true,
        encoding: 'utf8',
        timeout: PROCESS_LIST_TIMEOUT_MS,
      },
    );
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .flatMap((line) => {
        const [pid, parentPid, ...command] = line.split('\t');
        return /^\d+$/.test(pid) && /^\d+$/.test(parentPid)
          ? [
              {
                pid: Number(pid),
                parentPid: Number(parentPid),
                command: command.join('\t'),
              },
            ]
          : [];
      });
  }

  const { stdout } = await execFileAsync('ps', ['-axo', 'pid='], {
    encoding: 'utf8',
    timeout: PROCESS_LIST_TIMEOUT_MS,
  });
  return readPosixProcessRows(stdout, async (pid) => {
    const result = await execFileAsync(
      'ps',
      ['-ww', '-p', String(pid), '-o', 'pid=,ppid=,command='],
      { encoding: 'utf8', timeout: PROCESS_LIST_TIMEOUT_MS },
    );
    return result.stdout;
  });
}

function descendantPids(
  rows: readonly ProcessRow[],
  currentPid: number,
): Set<number> {
  const descendants = new Set<number>([currentPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (descendants.has(row.parentPid) && !descendants.has(row.pid)) {
        descendants.add(row.pid);
        changed = true;
      }
    }
  }
  return descendants;
}

function protectedPidsForProcess(
  rows: readonly ProcessRow[],
  currentPid: number,
  platform: NodeJS.Platform,
): Set<number> {
  const protectedPids =
    platform === 'linux'
      ? new Set<number>([currentPid])
      : descendantPids(rows, currentPid);
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  let cursor = byPid.get(currentPid);
  while (
    cursor &&
    cursor.parentPid > 0 &&
    !protectedPids.has(cursor.parentPid)
  ) {
    protectedPids.add(cursor.parentPid);
    cursor = byPid.get(cursor.parentPid);
  }
  return protectedPids;
}

async function readLinuxProcessIdentity(
  pid: number,
): Promise<string | undefined> {
  let statText: string;
  try {
    statText = await readFile(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    if (
      isErrnoException(error) &&
      (error.code === 'ENOENT' || error.code === 'ESRCH')
    ) {
      return undefined;
    }
    throw error;
  }
  const fields = statText
    .slice(statText.lastIndexOf(')') + 2)
    .trim()
    .split(/\s+/);
  if (fields[0] === 'Z' || fields[0] === 'X') return undefined;
  return fields[19];
}

function defaultKillProcess(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Best effort: process may have exited between enumeration and signal.
  }
}

async function defaultIsProcessAlive(
  pid: number,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (platform === 'linux') {
    try {
      const statText = await readFile(`/proc/${pid}/stat`, 'utf8');
      const state = statText
        .slice(statText.lastIndexOf(')') + 2)
        .split(/\s+/)[0];
      if (state === 'Z' || state === 'X') return false;
    } catch (error) {
      if (
        isErrnoException(error) &&
        (error.code === 'ENOENT' || error.code === 'ESRCH')
      ) {
        return false;
      }
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoException(error) && error.code === 'EPERM';
  }
}

async function resolveCleanupWorktreePaths(
  worktreePath: string,
  platform: NodeJS.Platform,
  resolveRealPath: (path: string) => Promise<string> = realpath,
): Promise<string[]> {
  const absolutePath = resolve(worktreePath);
  try {
    const [resolvedPath, resolvedParent] = await Promise.all([
      resolveRealPath(absolutePath),
      resolveRealPath(dirname(absolutePath)),
    ]);
    const expectedPath = resolve(resolvedParent, basename(absolutePath));
    const normalize = (value: string): string =>
      platform === 'win32' ? value.toLowerCase() : value;
    return normalize(resolvedPath) === normalize(expectedPath)
      ? Array.from(new Set([worktreePath, resolvedPath]))
      : [worktreePath];
  } catch {
    return [worktreePath];
  }
}

function selectProcessesReferencingPath(
  rows: readonly ProcessRow[],
  worktreePaths: readonly string[],
  protectedPids: ReadonlySet<number>,
  platform: NodeJS.Platform,
): number[] {
  const normalize = (value: string): string =>
    platform === 'win32' ? value.toLowerCase() : value;
  const normalizedPaths = worktreePaths.map(normalize);
  const referencesWorktree = (rawCommand: string): boolean => {
    const command = normalize(rawCommand);
    return normalizedPaths.some((candidate) => {
      let offset = command.indexOf(candidate);
      while (offset >= 0) {
        const previous = command[offset - 1];
        const next = command[offset + candidate.length];
        const hasLeadingBoundary =
          previous === undefined || /[\s=\\"']/.test(previous);
        const hasTrailingBoundary =
          next === undefined || /[\s/\\"']/.test(next);
        if (hasLeadingBoundary && hasTrailingBoundary) return true;
        offset = command.indexOf(candidate, offset + 1);
      }
      return false;
    });
  };
  const selected = new Set(
    rows
      .filter(
        (row) => !protectedPids.has(row.pid) && referencesWorktree(row.command),
      )
      .map((row) => row.pid),
  );
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const depth = (pid: number): number => {
    let value = 0;
    let cursor = byPid.get(pid);
    const seen = new Set<number>();
    while (cursor && selected.has(cursor.parentPid) && !seen.has(cursor.pid)) {
      seen.add(cursor.pid);
      value += 1;
      cursor = byPid.get(cursor.parentPid);
    }
    return value;
  };
  return Array.from(selected).sort((left, right) => depth(right) - depth(left));
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms);
    timer.unref?.();
  });
}

/**
 * Terminates processes referencing `worktreePath` before worktree removal,
 * mirroring Electron main's `terminateProcessesReferencingPath` policy.
 */
export async function terminateProcessesReferencingPath(
  worktreePath: string,
  overrides: WorktreeProcessCleanupOps,
): Promise<number> {
  const { platform } = overrides;
  const currentPid = overrides.currentPid ?? process.pid;
  const listProcesses =
    overrides.listProcesses ??
    ((): Promise<readonly ProcessRow[]> => listSystemProcesses(platform));
  const protectedPids =
    overrides.protectedPids ??
    ((rows: readonly ProcessRow[]): ReadonlySet<number> =>
      protectedPidsForProcess(rows, currentPid, platform));
  const kill = overrides.kill ?? defaultKillProcess;
  const isAlive =
    overrides.isAlive ??
    ((pid: number): Promise<boolean> => defaultIsProcessAlive(pid, platform));
  const processIdentity =
    overrides.processIdentity ??
    ((pid: number): Promise<string | undefined> =>
      platform === 'linux'
        ? readLinuxProcessIdentity(pid)
        : Promise.resolve(undefined));
  const delay = overrides.delay ?? defaultDelay;
  const resolveRealPath = overrides.resolveRealPath ?? realpath;

  const rows = await listProcesses();
  const worktreePaths = await resolveCleanupWorktreePaths(
    worktreePath,
    platform,
    resolveRealPath,
  );
  const owned = descendantPids(rows, currentPid);
  const pids = selectProcessesReferencingPath(
    rows,
    worktreePaths,
    protectedPids(rows),
    platform,
  ).filter((pid) => platform !== 'linux' || owned.has(pid));

  if (pids.length === 0) return 0;

  const initialRows = new Map(rows.map((row) => [row.pid, row]));
  const initialIdentities = new Map(
    await Promise.all(
      pids.map(
        async (pid): Promise<[number, string | undefined]> => [
          pid,
          await processIdentity(pid),
        ],
      ),
    ),
  );

  for (const pid of pids) kill(pid, 'SIGTERM');
  await delay(TERMINATION_GRACE_MS);

  const remainingRows = new Map(
    (await listProcesses()).map((row) => [row.pid, row]),
  );
  for (const pid of pids) {
    const initial = initialRows.get(pid);
    const remaining = remainingRows.get(pid);
    if (
      initial &&
      remaining &&
      initial.command === remaining.command &&
      (await isAlive(pid)) &&
      (initialIdentities.get(pid) === undefined ||
        initialIdentities.get(pid) === (await processIdentity(pid)))
    ) {
      kill(pid, 'SIGKILL');
    }
  }

  if (platform === 'linux') {
    const deadline = Date.now() + 2_000;
    for (let check = 0; ; check += 1) {
      const alive: number[] = [];
      for (const pid of pids) {
        const initial = initialRows.get(pid);
        const remaining = remainingRows.get(pid);
        if (
          initial &&
          remaining &&
          initial.command === remaining.command &&
          (await isAlive(pid)) &&
          (initialIdentities.get(pid) === undefined ||
            initialIdentities.get(pid) === (await processIdentity(pid)))
        ) {
          alive.push(pid);
        }
      }
      if (alive.length === 0) break;
      if (check >= EXIT_CHECK_COUNT || Date.now() >= deadline) {
        throw new WorktreeProcessCleanupError(
          `Worktree processes are still alive after termination (${alive.join(', ')}).`,
          'WORKTREE_PROCESSES_ALIVE',
        );
      }
      await delay(EXIT_CHECK_DELAY_MS);
    }
  }

  return pids.length;
}

function isPathInsideOrEqual(candidate: string, target: string): boolean {
  const cleanCandidate = candidate.replace(/ \(deleted\)$/, '');
  return cleanCandidate === target || cleanCandidate.startsWith(`${target}/`);
}

async function findLinuxOwnedWriters(
  paths: readonly string[],
): Promise<number[]> {
  let procEntries: string[];
  try {
    procEntries = await readdir('/proc');
  } catch {
    return [];
  }
  const numericPids = procEntries
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number);

  const parentByPid = new Map<number, number>();
  const livePids = new Set<number>();
  await Promise.all(
    numericPids.map(async (pid) => {
      try {
        const statText = await readFile(`/proc/${pid}/stat`, 'utf8');
        const fields = statText
          .slice(statText.lastIndexOf(')') + 2)
          .trim()
          .split(/\s+/);
        const state = fields[0];
        const ppid = Number(fields[1]);
        if (state === 'Z' || state === 'X' || !Number.isInteger(ppid)) return;
        parentByPid.set(pid, ppid);
        livePids.add(pid);
      } catch {
        // Process exited or unreadable.
      }
    }),
  );

  const owned = new Set<number>();
  const rows: ProcessRow[] = [];
  for (const [pid, parentPid] of parentByPid.entries()) {
    rows.push({ pid, parentPid, command: '' });
  }
  for (const pid of descendantPids(rows, process.pid)) {
    if (pid !== process.pid && livePids.has(pid)) owned.add(pid);
  }

  const normalizedTargets = paths.map((entry) => resolve(entry));
  const writers: number[] = [];

  for (const pid of owned) {
    let referencesTarget = false;
    try {
      const cwd = await readlink(`/proc/${pid}/cwd`);
      if (
        normalizedTargets.some((target) => isPathInsideOrEqual(cwd, target))
      ) {
        referencesTarget = true;
      }
    } catch {
      // Ignore vanished or inaccessible cwd.
    }

    if (!referencesTarget) {
      try {
        const fds = await readdir(`/proc/${pid}/fd`);
        for (const fd of fds) {
          try {
            const targetLink = await readlink(`/proc/${pid}/fd/${fd}`);
            if (
              normalizedTargets.some((target) =>
                isPathInsideOrEqual(targetLink, target),
              )
            ) {
              const fdinfo = await readFile(
                `/proc/${pid}/fdinfo/${fd}`,
                'utf8',
              ).catch(() => '');
              const flagsMatch = /^flags:\s*0?([0-7]+)/m.exec(fdinfo);
              const flags = flagsMatch ? Number.parseInt(flagsMatch[1], 8) : 0;
              const accessMode = flags & 0o3;
              if (accessMode === 1 || accessMode === 2) {
                referencesTarget = true;
                break;
              }
            }
          } catch {
            // Closed fd.
          }
        }
      } catch {
        // Process exited or inaccessible fd dir.
      }
    }

    if (referencesTarget) writers.push(pid);
  }

  return writers;
}

/**
 * Verifies on Linux that no daemon-owned child processes still hold active
 * writers into `worktreePath` before or after removal.
 */
export async function withLinuxWorktreeRemovalVerification<T>(
  worktreePath: string,
  remove: () => Promise<T>,
  overrides: LinuxRemovalVerificationOps,
): Promise<T> {
  const { platform } = overrides;
  if (platform !== 'linux') return remove();

  const paths = (
    await resolveCleanupWorktreePaths(
      worktreePath,
      platform,
      overrides.resolveRealPath,
    )
  ).map((candidate) => resolve(candidate));
  const findWriters = overrides.findWriters ?? findLinuxOwnedWriters;
  const delay = overrides.delay ?? defaultDelay;

  const verify = async (removed: boolean): Promise<void> => {
    const deadline = Date.now() + 2_000;
    for (let check = 0; ; check += 1) {
      const writers = await findWriters(paths);
      if (writers.length === 0) return;
      if (check >= EXIT_CHECK_COUNT || Date.now() >= deadline) {
        throw new WorktreeProcessCleanupError(
          removed
            ? `The directory was removed at ${worktreePath}, but app-owned writers are still active (${writers.join(', ')}); cleanup is incomplete.`
            : `The directory was retained at ${worktreePath} because app-owned writers are still active (${writers.join(', ')}).`,
          'WORKTREE_WRITERS_ACTIVE',
        );
      }
      await delay(EXIT_CHECK_DELAY_MS);
    }
  };

  await verify(false);
  const result = await remove();
  await verify(true);
  return result;
}

async function isMissingPath(path: string): Promise<boolean> {
  return lstat(path).then(
    () => false,
    (error: unknown) => hasErrorCode(error, 'ENOENT'),
  );
}

async function readWorktreeAdminDir(
  checkoutPath: string,
): Promise<string | null> {
  let content: string;
  try {
    content = await readFile(join(checkoutPath, '.git'), 'utf8');
  } catch {
    return null;
  }
  const line = content.split(/\r?\n/, 1)[0] ?? '';
  if (!line.startsWith('gitdir:')) return null;
  const target = line.slice('gitdir:'.length).trim();
  if (!target) return null;
  return isAbsolute(target) ? target : resolve(checkoutPath, target);
}

function createTimeoutSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason);
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort(
      new Error(`Worktree removal timed out after ${timeoutMs}ms.`),
    );
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

/**
 * Coordinates safe worktree checkout removal for `core-daemon` without
 * importing Electron main:
 *  - serializes concurrent removals per repository (`withWorktreeRemovalLock`),
 *  - terminates processes referencing the checkout path,
 *  - verifies Linux daemon-owned writers before and after removal,
 *  - strips Windows symlinks/junctions before `git worktree remove --force`
 *    (and before any `rm` fallback) so Git for Windows cannot traverse into
 *    external targets such as a shared pnpm store,
 *  - bounds removal by `getWorktreeDeleteTimeoutMs` with post-timeout
 *    completion detection, and prunes stale worktree admin entries.
 */
export function createWorktreeRemovalCoordinator(
  defaults: WorktreeRemovalCoordinatorOptions,
): WorktreeRemovalCoordinator {
  const { platform } = defaults;
  const queues = new Map<string, Promise<void>>();

  const removeReparsePoints =
    defaults.removeReparsePoints ??
    ((checkoutPath: string): Promise<void> =>
      removeWindowsWorktreeReparsePoints(checkoutPath, { platform }));
  const terminateProcesses =
    defaults.terminateProcesses ??
    ((checkoutPath: string): Promise<number> =>
      terminateProcessesReferencingPath(checkoutPath, { platform }));
  const verifyLinuxRemoval =
    defaults.verifyLinuxRemoval ??
    (<T>(checkoutPath: string, remove: () => Promise<T>): Promise<T> =>
      withLinuxWorktreeRemovalVerification(checkoutPath, remove, { platform }));
  const removeDirectoryFallback =
    defaults.removeDirectoryFallback ??
    ((checkoutPath: string): Promise<void> =>
      rm(checkoutPath, { recursive: true, force: true }));

  const queueKeyFor = (repoPath: string): string => {
    const resolved = resolve(repoPath);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };

  async function withWorktreeRemovalLock<T>(
    repoPath: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = queueKeyFor(repoPath);
    const previous = queues.get(key) ?? Promise.resolve();
    const removal = previous.catch(() => undefined).then(() => operation());
    const settled = removal.then(
      () => undefined,
      () => undefined,
    );
    queues.set(key, settled);
    try {
      return await removal;
    } finally {
      if (queues.get(key) === settled) {
        queues.delete(key);
      }
    }
  }

  async function removeWorktreeCheckout(
    request: SafeWorktreeRemovalRequest,
  ): Promise<void> {
    const { repoPath, checkoutPath } = request;
    refuseOptionLikeWorktreePath(checkoutPath);

    const timeoutMs =
      request.timeoutMs ??
      defaults.timeoutMs ??
      getWorktreeDeleteTimeoutMs(defaults.env, defaults.envPrefixes);

    await withWorktreeRemovalLock(repoPath, async () => {
      await terminateProcesses(checkoutPath).catch((error: unknown) => {
        if (
          platform === 'linux' &&
          error instanceof WorktreeProcessCleanupError
        ) {
          throw error;
        }
        defaults.onProcessCleanupWarning?.(checkoutPath, error);
      });

      const removeCheckout = async (): Promise<void> => {
        // Must succeed before Git (or fallback rm) touches the checkout, so
        // Git for Windows cannot traverse directory junctions into external
        // targets such as a shared pnpm store.
        await removeReparsePoints(checkoutPath);

        const resolvedCheckout = resolve(repoPath, checkoutPath);
        const adminDir = await readWorktreeAdminDir(resolvedCheckout);
        const { signal, cleanup } = createTimeoutSignal(
          timeoutMs,
          request.parentSignal,
        );

        let removeSucceeded = false;
        let removeError: unknown;
        try {
          const result = await request.runWorktreeRemove(
            repoPath,
            checkoutPath,
            signal,
          );
          if (result.exitCode === 0) {
            removeSucceeded = true;
          } else {
            removeError = new Error(
              `git worktree remove failed with exit code ${result.exitCode}`,
            );
          }
        } catch (error) {
          const timedOutOrKilled =
            signal.aborted || Reflect.get(Object(error), 'killed') === true;
          const alreadyRemoved =
            timedOutOrKilled &&
            adminDir !== null &&
            (await isMissingPath(resolvedCheckout)) &&
            (await isMissingPath(adminDir));
          if (alreadyRemoved) {
            removeSucceeded = true;
          } else {
            removeError = error;
          }
        } finally {
          cleanup();
        }

        if (!removeSucceeded) {
          if (request.fallbackRemoveOnFailure === false) {
            throw removeError instanceof Error
              ? removeError
              : new Error(String(removeError));
          }
          // Re-verify no reparse points remain before fallback directory rm.
          await removeReparsePoints(checkoutPath);
          await removeDirectoryFallback(checkoutPath);
        }
      };

      await verifyLinuxRemoval(checkoutPath, removeCheckout);

      if (request.pruneWorktrees) {
        const { signal: pruneSignal, cleanup: cleanupPrune } =
          createTimeoutSignal(GIT_PRUNE_TIMEOUT_MS, request.parentSignal);
        try {
          await request
            .pruneWorktrees(repoPath, pruneSignal)
            .catch(() => undefined);
        } finally {
          cleanupPrune();
        }
      }
    });
  }

  return {
    withWorktreeRemovalLock,
    removeWorktreeCheckout,
  };
}
