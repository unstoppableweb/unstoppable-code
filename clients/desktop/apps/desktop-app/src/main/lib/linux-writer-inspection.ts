export interface SyncLinuxProcFs {
  readFile(path: string): string;
  readlink(path: string): string;
  readdir(path: string): string[];
}

export interface CapturedLinuxOwner {
  identity: string;
  worktreeRelated: boolean;
}

export interface LinuxWriterInspectionInput {
  rootPid: number;
  worktreePaths: readonly string[];
  owners: ReadonlyArray<readonly [number, CapturedLinuxOwner]>;
  budgetMs: number;
}

export type LinuxWriterInspectionResult =
  | {
      readonly ok: true;
      readonly writers: number[];
      readonly owners: Array<[number, CapturedLinuxOwner]>;
    }
  | {
      readonly ok: false;
      readonly reason: 'incomplete' | 'error';
      readonly message: string;
      readonly code?: string;
      readonly owners?: Array<[number, CapturedLinuxOwner]>;
    };

class InspectionIncomplete extends Error {}

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

function isProcPermissionError(error: unknown): boolean {
  return ['EACCES', 'EPERM'].includes(errnoCode(error) ?? '');
}

function readProc<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(errnoCode(error) ?? '')) return undefined;
    throw error;
  }
}

export function pathReferencesWorktree(
  path: string,
  worktreePaths: readonly string[],
): boolean {
  const entry = path.replace(/ \(deleted\)$/, '');
  return worktreePaths.some(
    (candidate) => entry === candidate || entry.startsWith(`${candidate}/`),
  );
}

function readIdentity(
  pid: number,
  procFs: SyncLinuxProcFs,
): string | undefined {
  const stat = readProc(() => procFs.readFile(`/proc/${pid}/stat`));
  if (stat === undefined) return undefined;
  const fields = stat
    .slice(stat.lastIndexOf(')') + 2)
    .trim()
    .split(/\s+/);
  if (fields[0] === 'Z' || fields[0] === 'X') return undefined;
  return fields[19];
}

export function inspectLinuxWritersSync(
  input: LinuxWriterInspectionInput,
  procFs: SyncLinuxProcFs,
  now: () => number = Date.now,
): LinuxWriterInspectionResult {
  const owners = new Map(input.owners.map(([pid, owner]) => [pid, owner]));
  try {
    const writers = walk(input, owners, procFs, now);
    return { ok: true, writers, owners: [...owners] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof InspectionIncomplete)
      return { ok: false, reason: 'incomplete', message, owners: [...owners] };
    const code = errnoCode(error);
    return {
      ok: false,
      reason: 'error',
      message,
      owners: [...owners],
      ...(code === undefined ? {} : { code }),
    };
  }
}

function walk(
  input: LinuxWriterInspectionInput,
  owners: Map<number, CapturedLinuxOwner>,
  procFs: SyncLinuxProcFs,
  now: () => number,
): number[] {
  const { rootPid, worktreePaths } = input;
  const deadline = now() + input.budgetMs;
  const checkDeadline = (): void => {
    if (now() >= deadline)
      throw new InspectionIncomplete(
        'App-owned writer inspection exceeded its deadline; cleanup is incomplete.',
      );
  };
  const pending: Array<{
    pid: number;
    worktreeRelated: boolean;
    identity?: string;
  }> = [{ pid: rootPid, worktreeRelated: false }];
  for (const [pid, owner] of owners) {
    checkDeadline();
    try {
      if (readIdentity(pid, procFs) === owner.identity)
        pending.push({
          pid,
          worktreeRelated: owner.worktreeRelated,
          identity: owner.identity,
        });
      else owners.delete(pid);
    } catch (error) {
      if (owner.worktreeRelated || !isProcPermissionError(error)) throw error;
    }
  }
  const seen = new Map<number, boolean>();
  const writers = new Set<number>();
  while (pending.length > 0) {
    const candidate = pending.pop();
    if (candidate === undefined) continue;
    const previous = seen.get(candidate.pid);
    if (previous === true || (previous === false && !candidate.worktreeRelated))
      continue;
    const { pid } = candidate;
    checkDeadline();
    const root = `/proc/${pid}`;
    let inspectionFailure: Error | undefined;
    const readEvidence = <T>(read: () => T): T | undefined => {
      try {
        return readProc(read);
      } catch (error) {
        if (!isProcPermissionError(error)) throw error;
        inspectionFailure ??=
          error instanceof Error ? error : new Error(String(error));
        return undefined;
      }
    };
    const identity = readEvidence(() => readIdentity(pid, procFs));
    if (identity === undefined && inspectionFailure === undefined) continue;
    if (candidate.identity !== undefined && identity !== candidate.identity) {
      if (inspectionFailure && (candidate.worktreeRelated || pid === rootPid))
        throw inspectionFailure;
      continue;
    }
    const cwd = readEvidence(() => procFs.readlink(`${root}/cwd`));
    const command = readEvidence(() => procFs.readFile(`${root}/cmdline`));
    const commandReferencesWorktree =
      command
        ?.split('\0')
        .some((arg) =>
          pathReferencesWorktree(
            arg.slice(arg.indexOf('=') + 1),
            worktreePaths,
          ),
        ) ?? false;
    let worktreeRelated =
      candidate.worktreeRelated || commandReferencesWorktree;
    let writing =
      cwd !== undefined && pathReferencesWorktree(cwd, worktreePaths);
    worktreeRelated ||= writing;
    const handles = readEvidence(() => procFs.readdir(`${root}/fd`));
    for (const handle of handles ?? []) {
      checkDeadline();
      const target = readEvidence(() =>
        procFs.readlink(`${root}/fd/${handle}`),
      );
      if (
        target === undefined ||
        !pathReferencesWorktree(target, worktreePaths)
      )
        continue;
      worktreeRelated = true;
      const info = readEvidence(() =>
        procFs.readFile(`${root}/fdinfo/${handle}`),
      );
      const flags =
        info === undefined ? undefined : /^flags:\s+([0-7]+)/m.exec(info);
      if (flags && (Number.parseInt(flags[1], 8) & 3) !== 0) writing = true;
    }
    const childrenToInspect: number[] = [];
    const tasks = readEvidence(() => procFs.readdir(`${root}/task`));
    for (const task of tasks ?? []) {
      const children = readEvidence(() =>
        procFs.readFile(`${root}/task/${task}/children`),
      );
      if (
        children === undefined &&
        !inspectionFailure &&
        readEvidence(() => procFs.readFile(`${root}/task/${task}/stat`)) !==
          undefined
      )
        throw new InspectionIncomplete(
          'Linux process-child inspection is unavailable; cleanup is incomplete.',
        );
      for (const child of children?.trim().split(/\s+/) ?? []) {
        if (/^\d+$/.test(child)) childrenToInspect.push(Number(child));
      }
    }
    let finalIdentity: string | undefined;
    try {
      finalIdentity = readIdentity(pid, procFs);
    } catch (error) {
      if (!isProcPermissionError(error) || worktreeRelated || pid === rootPid)
        throw error;
      continue;
    }
    if (
      finalIdentity === undefined ||
      (identity !== undefined && finalIdentity !== identity)
    )
      continue;
    seen.set(pid, worktreeRelated);
    if (identity !== undefined) owners.set(pid, { identity, worktreeRelated });
    for (const child of childrenToInspect)
      pending.push({
        pid: child,
        worktreeRelated: pid !== rootPid && worktreeRelated,
      });
    if (writing) {
      writers.add(pid);
    } else if (inspectionFailure && (worktreeRelated || pid === rootPid)) {
      throw inspectionFailure;
    }
  }
  return [...writers];
}
