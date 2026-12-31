import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { parseLinuxStat } from '../supervision/process-table';

export type ProcessGroupMembers = ReadonlyMap<number, string>;
export type ProcessGroupTable = ReadonlyMap<number, ProcessGroupMembers>;
export type ProcessGroupTableReader = (
  pgids?: readonly number[],
) => Promise<ProcessGroupTable | null>;

export const PROCESS_TABLE_READ_BOUND_MS = 300;
const PS_TIMEOUT_MS = PROCESS_TABLE_READ_BOUND_MS;
const PS_MAX_BUFFER = 8 * 1024 * 1024;
const LINUX_READ_CONCURRENCY = 16;
export const MAX_RECORDED_PROCESS_GROUP_MEMBERS = 1_024;

function addMember(
  table: Map<number, Map<number, string>>,
  pgid: number,
  pid: number,
  start: string,
): void {
  let members = table.get(pgid);
  if (!members) {
    members = new Map();
    table.set(pgid, members);
  }
  members.set(pid, start);
}

async function readLinuxTable(): Promise<ProcessGroupTable | null> {
  let names: string[];
  try {
    names = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  } catch {
    return null;
  }
  const table = new Map<number, Map<number, string>>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < names.length) {
      const name = names[next];
      next += 1;
      try {
        const stat = parseLinuxStat(
          await readFile(`/proc/${name}/stat`, 'utf8'),
        );
        if (stat) addMember(table, stat.pgid, stat.pid, stat.startTicks);
      } catch {}
    }
  };
  await Promise.all(
    Array.from({ length: LINUX_READ_CONCURRENCY }, () => worker()),
  );
  return table;
}

function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

export function darwinProcessStart(epochSeconds: number): string {
  const [weekday = '', day = '', month = '', year = '', time = ''] = new Date(
    epochSeconds * 1000,
  )
    .toUTCString()
    .replace(',', '')
    .split(' ');
  return `${weekday} ${month} ${String(Number(day)).padStart(2)} ${time} ${year}`;
}

function paddedPsStart(start: string): string {
  return start.replace(/^(\S+ \S+) +(\d) /, '$1  $2 ');
}

export function parsePsProcessGroupTable(output: string): ProcessGroupTable {
  const table = new Map<number, Map<number, string>>();
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*\S)\s*$/.exec(line);
    if (!match || match[3]?.startsWith('Z')) continue;
    addMember(
      table,
      Number(match[2]),
      Number(match[1]),
      paddedPsStart(match[4] ?? ''),
    );
  }
  return table;
}

function readPsTable(): Promise<ProcessGroupTable | null> {
  return new Promise((resolve) => {
    execFile(
      '/bin/ps',
      ['-A', '-o', 'pid=,pgid=,stat=,lstart='],
      {
        encoding: 'utf8',
        env: { LC_ALL: 'C', TZ: 'UTC' },
        timeout: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER,
      },
      (error, stdout) =>
        resolve(error ? null : parsePsProcessGroupTable(stdout)),
    );
  });
}

export function readProcessGroupTable(
  platform: NodeJS.Platform = process.platform,
): Promise<ProcessGroupTable | null> {
  if (platform === 'linux') return readLinuxTable();
  if (platform === 'darwin') return readPsTable();
  return Promise.resolve(null);
}

export function killUnreapedLeaderGroup(
  pgid: number,
  thenContinue?: 'SIGCONT',
): void {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return;
  try {
    process.kill(-pgid, 'SIGKILL');
    if (thenContinue) process.kill(-pgid, thenContinue);
  } catch {}
}

export interface ProvenProcessGroupsOptions {
  readonly max: number;
  readonly log: (message: string) => void;
  readonly read?: ProcessGroupTableReader;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  readonly onRefresh?: (result: ProcessGroupRefresh) => void;
  readonly now?: () => number;
}

export interface ProcessGroupRefresh {
  readonly proven: number[];
  readonly gone: number[];
}

const NOTHING_PROVEN: ProcessGroupRefresh = Object.freeze({
  proven: [],
  gone: [],
});
const NOTHING_PROVEN_PROMISE = Promise.resolve(NOTHING_PROVEN);

interface Waiter {
  readonly deadline: number;
  readonly declared: number;
}

interface QueuedRead {
  readonly waiters: Set<Waiter>;
  result: Promise<ProcessGroupRefresh>;
}

interface OwnedGroup {
  readonly members: Map<number, string>;
  readonly unreaped?: () => boolean;
  readonly since: number;
  readonly order: number;
  readonly lapsed?: boolean;
}

export class ProvenProcessGroups {
  private readonly groups = new Map<number, OwnedGroup>();
  private readonly read: ProcessGroupTableReader;
  private readonly kill: (pid: number, signal: NodeJS.Signals) => void;
  private readonly now: () => number;
  private epoch = 0;
  private declared = 0;
  private reading: Promise<unknown> = Promise.resolve();
  private queued: QueuedRead | undefined;

  constructor(private readonly options: ProvenProcessGroupsOptions) {
    this.read =
      options.read ??
      ((): Promise<ProcessGroupTable | null> => readProcessGroupTable());
    this.kill =
      options.kill ??
      ((pid, signal): void => {
        process.kill(pid, signal);
      });
    this.now = options.now ?? ((): number => performance.now());
  }

  get size(): number {
    return this.groups.size;
  }

  has(pgid: number): boolean {
    return this.groups.has(pgid);
  }

  pgids(): number[] {
    return [...this.groups.keys()];
  }

  members(pgid: number): Array<[number, string]> {
    return [...(this.groups.get(pgid)?.members ?? [])];
  }

  declare(pgid: number, unreaped?: () => boolean): boolean {
    if (!this.groups.has(pgid) && this.groups.size >= this.options.max) {
      this.options.log(
        `Refused to own process group ${pgid}: this host already owns ${this.groups.size}, its limit.`,
      );
      return false;
    }
    this.groups.set(pgid, {
      members: new Map(),
      unreaped,
      since: this.epoch,
      order: (this.declared += 1),
    });
    return true;
  }

  adopt(pgid: number, members: Iterable<[number, string]>): boolean {
    const record = capped(members);
    if (record.size === 0) return this.declare(pgid);
    if (!this.groups.has(pgid) && this.groups.size >= this.options.max)
      return this.declare(pgid);
    this.groups.set(pgid, {
      members: record,
      since: this.epoch,
      order: (this.declared += 1),
    });
    return true;
  }

  release(pgid: number): boolean {
    return this.groups.delete(pgid);
  }

  clear(): void {
    this.groups.clear();
  }

  verify(
    table: ProcessGroupTable | null,
    before = Number.POSITIVE_INFINITY,
    callers?: readonly Waiter[],
  ): ProcessGroupRefresh {
    const proven: number[] = [];
    const gone: number[] = [];
    if (!table) {
      if (this.groups.size > 0)
        this.options.log(
          'Could not read the process table: no group proven by this read.',
        );
      this.lapse((group) => group.since < before);
      return { proven, gone };
    }
    const live = callers && [...callers];
    const inTime = (): boolean => {
      if (!live) return true;
      for (;;) {
        const now = this.now();
        const expired = live.filter((caller) => now >= caller.deadline);
        if (expired.length === 0) return live.length > 0;
        for (const caller of expired) {
          this.lapseFor(caller);
          live.splice(live.indexOf(caller), 1);
        }
      }
    };
    const forget = (pgid: number): void => {
      this.groups.delete(pgid);
      gone.push(pgid);
      this.options.log(
        `Stopped owning process group ${pgid}: it can't be proven to be the group this host started.`,
      );
    };
    const staged: Array<[number, Map<number, string>, number]> = [];
    for (const [pgid, { since }] of this.groups) {
      if (since >= before) continue;
      if (!inTime()) break;
      const group = this.groups.get(pgid);
      const current = table.get(pgid);
      if (!group || !current || current.size === 0) {
        this.groups.delete(pgid);
        gone.push(pgid);
        continue;
      }
      if (!continuous(pgid, group, current)) {
        forget(pgid);
        continue;
      }
      const members = capped(current);
      if (!inTime()) break;
      if (this.groups.get(pgid)?.lapsed) {
        forget(pgid);
        continue;
      }
      staged.push([pgid, members, group.order]);
    }
    if (staged.length === 0 || !inTime()) return { proven, gone };
    for (const [pgid, members, order] of staged) {
      const group = this.groups.get(pgid);
      if (group?.order !== order || group.lapsed) continue;
      this.groups.set(pgid, { members, since: -1, order });
      proven.push(pgid);
    }
    return { proven, gone };
  }

  private lapse(affected: (group: OwnedGroup) => boolean): void {
    for (const [pgid, group] of this.groups)
      if (group.members.size === 0 && !group.unreaped && affected(group))
        this.groups.set(pgid, { ...group, lapsed: true });
  }

  refresh(
    boundMs: number = PROCESS_TABLE_READ_BOUND_MS,
  ): Promise<ProcessGroupRefresh> {
    let pending = this.queued;
    if (!pending) {
      const read: QueuedRead = {
        waiters: new Set(),
        result: NOTHING_PROVEN_PROMISE,
      };
      read.result = this.reading.then(async () => {
        if (this.queued === read) this.queued = undefined;
        this.epoch += 1;
        const before = this.epoch;
        const table = await within(
          this.read(this.pgids()).catch(() => null),
          PROCESS_TABLE_READ_BOUND_MS,
          null,
        );
        const now = this.now();
        const live: Waiter[] = [];
        for (const waiter of read.waiters)
          if (now < waiter.deadline) live.push(waiter);
          else this.lapseFor(waiter);
        if (live.length === 0) return NOTHING_PROVEN;
        const result = this.verify(table, before, live);
        this.options.onRefresh?.(result);
        return result;
      });
      this.queued = pending = read;
      this.reading = read.result.catch(() => undefined);
    }
    return this.waitWithin(pending, boundMs);
  }

  private waitWithin(
    read: QueuedRead,
    ms: number,
  ): Promise<ProcessGroupRefresh> {
    const waiter: Waiter = {
      deadline: this.now() + Math.max(0, ms),
      declared: this.declared,
    };
    read.waiters.add(waiter);
    return new Promise((resolve) => {
      const expire = (): void => {
        this.lapseFor(waiter);
        resolve(NOTHING_PROVEN);
      };
      const arm = (delay: number): NodeJS.Timeout => {
        const armed = setTimeout(() => {
          const left = waiter.deadline - this.now();
          if (left > 0 && read.waiters.has(waiter)) {
            timer = arm(left);
            return;
          }
          if (!read.waiters.delete(waiter)) return;
          expire();
        }, delay);
        armed.unref();
        return armed;
      };
      let timer = arm(Math.max(0, ms));
      const settle = (result: ProcessGroupRefresh): void => {
        if (!read.waiters.delete(waiter)) return;
        clearTimeout(timer);
        if (this.now() < waiter.deadline) resolve(result);
        else expire();
      };
      read.result.then(settle, () => settle(NOTHING_PROVEN));
    });
  }

  private lapseFor(waiter: Waiter): void {
    this.lapse((group) => group.order <= waiter.declared);
  }

  async freezeAndKill(
    stopOwner: (frozen: readonly number[]) => Promise<void>,
    boundMs: number = PROCESS_TABLE_READ_BOUND_MS,
  ): Promise<{ readonly frozen: number[]; readonly killed: number[] }> {
    const frozen =
      this.groups.size === 0
        ? []
        : this.signal('SIGSTOP', (await this.refresh(boundMs)).proven);
    await stopOwner(frozen);
    if (this.groups.size === 0) return { frozen, killed: [] };
    const killed = this.signal('SIGKILL', (await this.refresh(boundMs)).proven);
    this.signal('SIGCONT', killed);
    return { frozen, killed };
  }

  signal(signal: NodeJS.Signals, proven: readonly number[]): number[] {
    const signalled: number[] = [];
    for (const pgid of proven) {
      if (!this.groups.has(pgid)) continue;
      try {
        this.kill(-pgid, signal);
        signalled.push(pgid);
      } catch {}
    }
    return signalled;
  }
}

function continuous(
  pgid: number,
  group: OwnedGroup,
  current: ProcessGroupMembers,
): boolean {
  if (group.members.size === 0)
    return !group.lapsed && current.has(pgid) && (group.unreaped?.() ?? true);
  for (const [pid, start] of group.members)
    if (current.get(pid) === start) return true;
  return false;
}

function capped(members: Iterable<[number, string]>): Map<number, string> {
  const record = new Map<number, string>();
  for (const [pid, start] of members) {
    if (record.size >= MAX_RECORDED_PROCESS_GROUP_MEMBERS) break;
    if (
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      typeof start === 'string' &&
      start.length > 0 &&
      start.length <= 64
    )
      record.set(pid, start);
  }
  return record;
}
