import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { listLinuxProcesses } from '@canopy/core-runtime/node/git/linux-process-list';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { readFile, readdir, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import type {
  CapturedLinuxOwner,
  LinuxWriterInspectionInput,
  LinuxWriterInspectionResult,
} from './linux-writer-inspection';

const execFileAsync = promisify(execFile);
const TERMINATION_GRACE_MS = 750;
const PROCESS_LIST_TIMEOUT_MS = 5_000;
const POSIX_COMMAND_READ_CONCURRENCY = 16;
const EXIT_CHECK_COUNT = 20;
const EXIT_CHECK_DELAY_MS = 25;

export type WorktreeProcessCleanupCode =
  | 'WORKTREE_WRITERS_ACTIVE'
  | 'WORKTREE_WRITER_INSPECTION_INCOMPLETE'
  | 'WORKTREE_PROCESSES_ALIVE';

export class WorktreeProcessCleanupError extends Error {
  constructor(
    message: string,
    readonly code: WorktreeProcessCleanupCode = 'WORKTREE_WRITERS_ACTIVE',
  ) {
    super(message);
  }
}

interface LinuxWriterVerificationOps {
  findWriters(paths: readonly string[]): Promise<number[]>;
  delay(ms: number): Promise<void>;
  inspect: LinuxWriterInspector;
  additionalPaths: readonly string[];
}

export type LinuxWriterInspector = (
  input: LinuxWriterInspectionInput,
) => Promise<LinuxWriterInspectionResult>;

const INSPECTION_BUDGET_MS = 10_000;
const INSPECTION_TIMEOUT_MS = 15_000;
const INCOMPLETE_INSPECTION_MESSAGE =
  'App-owned writer inspection did not finish; cleanup is incomplete.';

let inspectorForTests: LinuxWriterInspector | undefined;

export function __setLinuxWriterInspectorForTests(
  inspector: LinuxWriterInspector | undefined,
): void {
  inspectorForTests = inspector;
}

function incompleteInspection(message = INCOMPLETE_INSPECTION_MESSAGE): {
  ok: false;
  reason: 'incomplete';
  message: string;
} {
  return { ok: false, reason: 'incomplete', message };
}

function isInspectionResult(
  value: unknown,
): value is LinuxWriterInspectionResult {
  if (typeof value !== 'object' || value === null || !('ok' in value))
    return false;
  if (value.ok === true)
    return (
      'writers' in value &&
      Array.isArray(value.writers) &&
      value.writers.every((pid) => Number.isInteger(pid)) &&
      'owners' in value &&
      Array.isArray(value.owners)
    );
  return (
    value.ok === false &&
    'reason' in value &&
    (value.reason === 'incomplete' || value.reason === 'error') &&
    'message' in value &&
    typeof value.message === 'string' &&
    (!('owners' in value) || Array.isArray(value.owners))
  );
}

const defaultInspector: LinuxWriterInspector = (input) =>
  inspectorForTests !== undefined
    ? inspectorForTests(input)
    : inspectOnWorker(input);

const inspectOnWorker: LinuxWriterInspector = (input) =>
  new Promise((resolveResult) => {
    let settled = false;
    let worker: Worker | undefined;
    const finish = (result: LinuxWriterInspectionResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker?.terminate().catch(() => undefined);
      resolveResult(result);
    };
    const timer = setTimeout(
      () => finish(incompleteInspection()),
      INSPECTION_TIMEOUT_MS,
    );
    try {
      worker = new Worker(
        join(__dirname, 'linux-writer-inspection-worker.js'),
        {
          workerData: { input, procRoot: '/proc' },
          name: 'linux-writer-inspection',
        },
      );
    } catch {
      finish(incompleteInspection());
      return;
    }
    worker.once('message', (message: unknown) =>
      finish(isInspectionResult(message) ? message : incompleteInspection()),
    );
    worker.once('error', () => finish(incompleteInspection()));
    worker.once('exit', () => finish(incompleteInspection()));
  });

interface LinuxProcFs {
  readFile(path: string): Promise<string>;
  readlink(path: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
}

const linuxProcFs: LinuxProcFs = {
  readFile: (path) => readFile(path, 'utf8'),
  readlink,
  readdir,
};

async function readProc<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (
      isErrnoException(error) &&
      ['ENOENT', 'ESRCH'].includes(error.code ?? '')
    )
      return undefined;
    throw error;
  }
}

interface LinuxWriterTracking {
  owners: Map<number, CapturedLinuxOwner>;
  paths: Set<string>;
  unresolved: boolean;
  activeAttempts: number;
}

const linuxWriterTracking = new AsyncLocalStorage<LinuxWriterTracking>();
const unresolvedLinuxWorktrees = new Map<string, LinuxWriterTracking>();

function createLinuxWriterTracking(): LinuxWriterTracking {
  return {
    owners: new Map(),
    paths: new Set(),
    unresolved: false,
    activeAttempts: 0,
  };
}

export async function withLinuxWorktreeWriterTracking<T>(
  run: () => Promise<T>,
  worktreeKey?: string,
): Promise<T> {
  if (hostOperatingSystem() !== 'linux') return run();
  const retained =
    worktreeKey === undefined
      ? undefined
      : unresolvedLinuxWorktrees.get(worktreeKey);
  if (retained !== undefined && linuxWriterTracking.getStore() === retained)
    return run();
  const tracking = retained ?? createLinuxWriterTracking();
  if (worktreeKey !== undefined)
    unresolvedLinuxWorktrees.set(worktreeKey, tracking);
  tracking.activeAttempts += 1;
  try {
    const result = await linuxWriterTracking.run(tracking, run);
    if (
      worktreeKey !== undefined &&
      tracking.activeAttempts === 1 &&
      !tracking.unresolved &&
      unresolvedLinuxWorktrees.get(worktreeKey) === tracking
    )
      unresolvedLinuxWorktrees.delete(worktreeKey);
    return result;
  } finally {
    tracking.activeAttempts -= 1;
  }
}

async function inspectLinuxWriters(
  paths: readonly string[],
  tracking: LinuxWriterTracking,
  inspect: LinuxWriterInspector,
): Promise<number[]> {
  for (const path of paths) tracking.paths.add(path);
  tracking.unresolved = true;
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race<LinuxWriterInspectionResult>([
    inspect({
      rootPid: process.pid,
      worktreePaths: [...tracking.paths],
      owners: [...tracking.owners],
      budgetMs: INSPECTION_BUDGET_MS,
    }).catch(() => incompleteInspection()),
    new Promise<LinuxWriterInspectionResult>((resolveTimeout) => {
      timer = setTimeout(
        () => resolveTimeout(incompleteInspection()),
        INSPECTION_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
  if (result.ok || result.owners !== undefined) {
    tracking.owners.clear();
    for (const [pid, owner] of result.owners ?? [])
      tracking.owners.set(pid, owner);
  }
  if (!result.ok) {
    if (result.reason === 'incomplete')
      throw new WorktreeProcessCleanupError(
        result.message,
        'WORKTREE_WRITER_INSPECTION_INCOMPLETE',
      );
    throw Object.assign(
      new Error(result.message),
      result.code === undefined ? {} : { code: result.code },
    );
  }
  tracking.unresolved = result.writers.length > 0;
  return result.writers;
}

async function readLinuxProcessIdentity(
  pid: number,
  procFs: LinuxProcFs = linuxProcFs,
): Promise<string | undefined> {
  const stat = await readProc(() => procFs.readFile(`/proc/${pid}/stat`));
  if (stat === undefined) return undefined;
  const fields = stat
    .slice(stat.lastIndexOf(')') + 2)
    .trim()
    .split(/\s+/);
  if (fields[0] === 'Z' || fields[0] === 'X') return undefined;
  return fields[19];
}

export async function captureLinuxWorktreeWriterVerification(
  worktreePath: string,
  inspect: LinuxWriterInspector = defaultInspector,
): Promise<() => Promise<void>> {
  if (hostOperatingSystem() !== 'linux') return async (): Promise<void> => {};
  const paths = await resolveCleanupWorktreePaths(worktreePath);
  const tracking =
    linuxWriterTracking.getStore() ?? createLinuxWriterTracking();
  await inspectLinuxWriters(paths, tracking, inspect);
  return async (): Promise<void> => {
    await withLinuxWorktreeRemovalVerification(worktreePath, async () => {}, {
      findWriters: () => inspectLinuxWriters(paths, tracking, inspect),
    });
  };
}

export async function withLinuxWorktreeRemovalVerification<T>(
  worktreePath: string,
  remove: () => Promise<T>,
  overrides: Partial<LinuxWriterVerificationOps> = {},
): Promise<T> {
  if (hostOperatingSystem() !== 'linux') return remove();
  const paths = (
    await Promise.all(
      [worktreePath, ...(overrides.additionalPaths ?? [])].map((path) =>
        resolveCleanupWorktreePaths(path),
      ),
    )
  )
    .flat()
    .map((path) => resolve(path));
  const tracking =
    linuxWriterTracking.getStore() ?? createLinuxWriterTracking();
  const findWriters =
    overrides.findWriters ??
    ((candidates: readonly string[]): Promise<number[]> =>
      inspectLinuxWriters(
        candidates,
        tracking,
        overrides.inspect ?? defaultInspector,
      ));
  const delay =
    overrides.delay ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms)));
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

export interface ProcessRow {
  pid: number;
  parentPid: number;
  command: string;
}

interface WorktreeProcessCleanupOps {
  currentPid: number;
  listProcesses(): Promise<ProcessRow[]>;
  protectedPids(rows: readonly ProcessRow[]): Set<number>;
  kill(pid: number, signal: NodeJS.Signals): void;
  isAlive(pid: number): boolean | Promise<boolean>;
  processIdentity(pid: number): Promise<string | undefined>;
  delay(ms: number): Promise<void>;
  resolveRealPath(path: string): Promise<string>;
}

export async function readPosixProcessRows(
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
      } catch {}
    }
  };
  const workerCount = Math.min(POSIX_COMMAND_READ_CONCURRENCY, pids.length);
  await Promise.all(Array.from({ length: workerCount }, () => readNext()));
  return rows.filter((row): row is ProcessRow => row !== undefined);
}

async function listProcesses(): Promise<ProcessRow[]> {
  const readWithPs = (pidOutput: string): Promise<ProcessRow[]> =>
    readPosixProcessRows(pidOutput, async (pid) => {
      const result = await execFileAsync(
        'ps',
        ['-ww', '-p', String(pid), '-o', 'pid=,ppid=,command='],
        { encoding: 'utf8', timeout: PROCESS_LIST_TIMEOUT_MS },
      );
      return result.stdout;
    });
  return listLinuxProcesses(readWithPs);
}

export function protectedPidsForCurrentProcess(
  rows: readonly ProcessRow[],
  currentPid = process.pid,
): Set<number> {
  const protectedPids = new Set([currentPid]);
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

function defaultKill(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {}
}

async function defaultIsAlive(pid: number): Promise<boolean> {
  const stat = await readProc(() => linuxProcFs.readFile(`/proc/${pid}/stat`));
  if (stat === undefined) return false;
  const state = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[0];
  if (state === 'Z' || state === 'X') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoException(error) && error.code === 'EPERM';
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  );
}

const defaultOps: WorktreeProcessCleanupOps = {
  currentPid: process.pid,
  listProcesses,
  protectedPids: protectedPidsForCurrentProcess,
  kill: defaultKill,
  isAlive: defaultIsAlive,
  processIdentity: (pid) => readLinuxProcessIdentity(pid),
  delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  resolveRealPath: realpath,
};

export async function resolveCleanupWorktreePaths(
  worktreePath: string,
  resolveRealPath: (path: string) => Promise<string> = realpath,
): Promise<string[]> {
  const absolutePath = resolve(worktreePath);
  try {
    const [resolvedPath, resolvedParent] = await Promise.all([
      resolveRealPath(absolutePath),
      resolveRealPath(dirname(absolutePath)),
    ]);
    const expectedPath = resolve(resolvedParent, basename(absolutePath));
    return resolvedPath === expectedPath
      ? Array.from(new Set([worktreePath, resolvedPath]))
      : [worktreePath];
  } catch {
    return [worktreePath];
  }
}

export function selectProcessesReferencingPath(
  rows: readonly ProcessRow[],
  worktreePaths: string | readonly string[],
  protectedPids: ReadonlySet<number>,
): number[] {
  const paths: readonly string[] =
    typeof worktreePaths === 'string' ? [worktreePaths] : worktreePaths;
  const referencesWorktree = (command: string): boolean => {
    return paths.some((candidate) => {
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

export async function terminateProcessesReferencingPath(
  worktreePath: string,
  overrides: Partial<WorktreeProcessCleanupOps> = {},
): Promise<number> {
  if (hostOperatingSystem() !== 'linux') return 0;
  const ops = { ...defaultOps, ...overrides };
  const rows = await ops.listProcesses();
  const worktreePaths = await resolveCleanupWorktreePaths(
    worktreePath,
    ops.resolveRealPath,
  );
  const owned = descendantPids(rows, ops.currentPid);
  const pids = selectProcessesReferencingPath(
    rows,
    worktreePaths,
    ops.protectedPids(rows),
  ).filter((pid) => owned.has(pid));
  const initialRows = new Map(rows.map((row) => [row.pid, row]));
  const initialIdentities = new Map(
    await Promise.all(
      pids.map(async (pid): Promise<[number, string | undefined]> => [
        pid,
        await ops.processIdentity(pid),
      ]),
    ),
  );
  for (const pid of pids) ops.kill(pid, 'SIGTERM');
  if (pids.length === 0) return 0;
  await ops.delay(TERMINATION_GRACE_MS);
  const remainingRows = new Map(
    (await ops.listProcesses()).map((row) => [row.pid, row]),
  );
  for (const pid of pids) {
    const initial = initialRows.get(pid);
    const remaining = remainingRows.get(pid);
    if (
      initial &&
      remaining &&
      initial.command === remaining.command &&
      (await ops.isAlive(pid)) &&
      (initialIdentities.get(pid) === undefined ||
        initialIdentities.get(pid) === (await ops.processIdentity(pid)))
    ) {
      ops.kill(pid, 'SIGKILL');
    }
  }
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
        (await ops.isAlive(pid)) &&
        (initialIdentities.get(pid) === undefined ||
          initialIdentities.get(pid) === (await ops.processIdentity(pid)))
      )
        alive.push(pid);
    }
    if (alive.length === 0) break;
    if (check >= EXIT_CHECK_COUNT || Date.now() >= deadline) {
      throw new WorktreeProcessCleanupError(
        `Worktree processes are still alive after termination (${alive.join(', ')}).`,
        'WORKTREE_PROCESSES_ALIVE',
      );
    }
    await ops.delay(EXIT_CHECK_DELAY_MS);
  }
  return pids.length;
}
