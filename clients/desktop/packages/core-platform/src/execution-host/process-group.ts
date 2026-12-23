import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { parseLinuxStat } from '../supervision/process-table';

/*
 * Ownership proof for detached process groups a host started (CAN-9909).
 *
 * A process group ID is a PID, and the kernel never hands a PID out again
 * while any process still belongs to the group of that ID. Once the group
 * empties, the ID can come back as an unrelated group, and a signal to the
 * old ID would reach it. So table-based signals require a fresh read of
 * the process table showing a member this host recorded earlier,
 * by PID and start time: that member has stayed in the group since it was
 * recorded, so the group has never emptied, and its ID was never reused.
 * Every read that proves a group records its current members, so members
 * started later keep the proof once earlier ones exit.
 *
 * A group is declared the moment its leader is spawned, before any read: a
 * declared group is proven by its leader (PID = group ID) still leading it,
 * and, where the caller can tell, by the leader not having been reaped yet.
 * A group the table can't prove is forgotten. A group whose recorded
 * members all left between reads can outlive the host. Reuse between a read
 * and its signal (or a declaration and the first read) would require the
 * PID counter to wrap round to the group's ID in that time.
 *
 * Every read is bounded ({@link PROCESS_TABLE_READ_BOUND_MS}): a read that
 * runs past its bound proves nothing. A parent can separately prove ownership
 * by its own unreaped child (see killUnreapedLeaderGroup). A
 * process whose entry can't be read is left out of the read (fail closed: it
 * can only take proof away, never add any), rather than voiding the read.
 *
 * A host's teardown has one owner, {@link ProvenProcessGroups.freezeAndKill}:
 * it freezes (SIGSTOP) every group a fresh read proves before anything else
 * signals a member, so no member forks or exits unrecorded, then lets the
 * caller stop its own side, re-reads once, and SIGKILLs (then SIGCONTs) only
 * what that second read proves. The SIGSTOP read's proof is never reused.
 */

/** PID to start time, as this platform's process table reports it. */
export type ProcessGroupMembers = ReadonlyMap<number, string>;
/** Process group ID to its live members. Zombies are not members. */
export type ProcessGroupTable = ReadonlyMap<number, ProcessGroupMembers>;
export type ProcessGroupTableReader = () => Promise<ProcessGroupTable | null>;

/**
 * How long one read of the process table may take, queueing included. A
 * slower read proves nothing. Bounded well inside a host's teardown.
 */
export const PROCESS_TABLE_READ_BOUND_MS = 300;
const PS_TIMEOUT_MS = PROCESS_TABLE_READ_BOUND_MS;
const PS_MAX_BUFFER = 8 * 1024 * 1024;
const LINUX_READ_CONCURRENCY = 16;
/** The most members one group's record keeps. */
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
  // An entry that can't be read (exited, or hidden by hidepid) is left out:
  // a missing member can only take a group's proof away, never prove one.
  const worker = async (): Promise<void> => {
    while (next < names.length) {
      const name = names[next];
      next += 1;
      try {
        const stat = parseLinuxStat(
          await readFile(`/proc/${name}/stat`, 'utf8'),
        );
        if (stat) addMember(table, stat.pgid, stat.pid, stat.startTicks);
      } catch {
        // Skipped.
      }
    }
  };
  await Promise.all(
    Array.from({ length: LINUX_READ_CONCURRENCY }, () => worker()),
  );
  return table;
}

/** `promise`, or `fallback` once `ms` pass first. */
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

/**
 * `ps -A -o pid=,pgid=,stat=,lstart=` rows, zombies left out. `lstart` has
 * one-second precision; macOS hands PIDs out in increasing order, so a PID
 * only comes back with the same start second after the counter wraps round
 * its whole range within that second.
 */
export function parsePsProcessGroupTable(output: string): ProcessGroupTable {
  const table = new Map<number, Map<number, string>>();
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*\S)\s*$/.exec(line);
    if (!match || match[3]?.startsWith('Z')) continue;
    addMember(table, Number(match[2]), Number(match[1]), match[4] ?? '');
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

/**
 * Reads every live process's group and start time: procfs on Linux, `ps` on
 * macOS. Null when the table can't be read (and on any other platform), which
 * proves nothing.
 */
export function readProcessGroupTable(
  platform: NodeJS.Platform = process.platform,
): Promise<ProcessGroupTable | null> {
  if (platform === 'linux') return readLinuxTable();
  if (platform === 'darwin') return readPsTable();
  return Promise.resolve(null);
}

/**
 * SIGKILLs the group of a leader this host spawned and has not reaped yet
 * (its PID, so its group's ID, can't have been reused), as a host does with
 * a process it refuses to own. Teardown also continues a possibly frozen
 * group immediately after a successful kill.
 */
export function killUnreapedLeaderGroup(
  pgid: number,
  thenContinue?: 'SIGCONT',
): void {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return;
  try {
    process.kill(-pgid, 'SIGKILL');
    if (thenContinue) process.kill(-pgid, thenContinue);
  } catch {
    // Not leading a group, or gone.
  }
}

export interface ProvenProcessGroupsOptions {
  /** The most groups held at once; a declaration past it is refused and logged. */
  readonly max: number;
  readonly log: (message: string) => void;
  readonly read?: ProcessGroupTableReader;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Told the outcome of every read, in order (the caller's own records). */
  readonly onRefresh?: (result: ProcessGroupRefresh) => void;
  /** Monotonic milliseconds for read deadlines (default `performance.now`). */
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

/** One caller sharing a read, until its result or its bound timer settles it. */
interface Waiter {
  /** Monotonic deadline; past it, nothing reaches this caller. */
  readonly deadline: number;
  /** Groups declared at or before this count were declared before the call. */
  readonly declared: number;
}

/** One table read and the callers still waiting on it. */
interface QueuedRead {
  readonly waiters: Set<Waiter>;
  result: Promise<ProcessGroupRefresh>;
}

interface OwnedGroup {
  /** Recorded members; empty until the first read proves the group. */
  readonly members: Map<number, string>;
  /** For a declared group not yet proven: false once its leader was reaped. */
  readonly unreaped?: () => boolean;
  /** The read epoch it was declared or reported in; later reads judge it. */
  readonly since: number;
  /** Its place in declaration order, so a caller knows what predates it. */
  readonly order: number;
  /**
   * Declared with no way to tell its leader was reaped, and a read since
   * failed: its leader alone no longer proves it (only reported members do).
   */
  readonly lapsed?: boolean;
}

/**
 * The detached process groups a host owns, each with the members recorded
 * as proof of it. See the file comment for the proof.
 */
export class ProvenProcessGroups {
  private readonly groups = new Map<number, OwnedGroup>();
  private readonly read: ProcessGroupTableReader;
  private readonly kill: (pid: number, signal: NodeJS.Signals) => void;
  private readonly now: () => number;
  /** Counts table reads, so a read never judges a group newer than itself. */
  private epoch = 0;
  /** Counts declarations and reports, in order. */
  private declared = 0;
  /** Reads run one at a time, so an older read never overwrites a newer one. */
  private reading: Promise<unknown> = Promise.resolve();
  /** A queued read that has not started yet; later callers share it. */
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

  /** The recorded members of an owned group, as `[pid, start]` pairs. */
  members(pgid: number): Array<[number, string]> {
    return [...(this.groups.get(pgid)?.members ?? [])];
  }

  /**
   * Declares a group whose leader (PID `pgid`) this host just spawned,
   * before any read. `unreaped` reports whether the leader is still
   * unreaped, so its PID can't have been reused. A group already owned under
   * that ID is replaced: a new leader can only get the PID once the old
   * group emptied. Returns false, logging, past the cap; the caller must
   * then stop the leader itself.
   */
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

  /**
   * Records members another part of this host read and proved (a host entry
   * reporting to its shell); with no members, declares the group instead. A
   * new group counts against the cap. Returns false when refused.
   */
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

  /**
   * Re-proves every owned group against one read of the table. A proven
   * group's record becomes its current members; a drained group is
   * released; a group none of whose recorded members is left (or, while
   * only declared, whose leader no longer leads it or was reaped) is
   * forgotten and logged. An unreadable table proves nothing and changes
   * nothing, except that a group declared with no reaping check can no
   * longer be proven by its leader alone. Groups declared or reported at or
   * after epoch `before` (once a read started) are left for the next read.
   * With `callers`, the monotonic clock is checked against every caller's
   * deadline before each group and again before its record is written: a
   * caller past its deadline lapses the bare declarations made before its
   * call at once, and once no caller is left in time the rest change no
   * ownership. Proven groups' records are written only after every group
   * was judged and one last clock read still finds a caller in time, with
   * no log or other caller code between that read and the writes.
   */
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
    // False once no caller is left inside its deadline. The clock is read
    // again after any caller lapses, so a caller expiring meanwhile is caught
    // by a fresh sample, never judged against a stale one.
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
    // Proven groups' new records, written only once a final check finds a
    // caller still in time: a later group's stall (a slow log write, say) must
    // not leave behind a record no caller in time ever saw.
    const staged: Array<[number, Map<number, string>, number]> = [];
    for (const [pgid, { since }] of this.groups) {
      if (since >= before) continue;
      if (!inTime()) break;
      // Read again: a caller that just expired may have lapsed it.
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
      // A deadline may pass while the members are copied.
      if (!inTime()) break;
      if (this.groups.get(pgid)?.lapsed) {
        forget(pgid);
        continue;
      }
      staged.push([pgid, members, group.order]);
    }
    if (staged.length === 0 || !inTime()) return { proven, gone };
    // Nothing between that check and the writes may run caller code (a log
    // write can stall), so a group a caller lapsed since it was judged is
    // left owned but lapsed: unprovable and never signalled, until a later
    // readable table drops it (forgotten and logged, or released as drained).
    for (const [pgid, members, order] of staged) {
      const group = this.groups.get(pgid);
      // Replaced by a newer declaration, or lapsed since it was judged.
      if (group?.order !== order || group.lapsed) continue;
      this.groups.set(pgid, { members, since: -1, order });
      proven.push(pgid);
    }
    return { proven, gone };
  }

  /**
   * A group `affected` selects (by when it was declared) with no reaping
   * check can no longer be proven by its leader alone (only reported
   * members prove it).
   */
  private lapse(affected: (group: OwnedGroup) => boolean): void {
    for (const [pgid, group] of this.groups)
      if (group.members.size === 0 && !group.unreaped && affected(group))
        this.groups.set(pgid, { ...group, lapsed: true });
  }

  /**
   * Reads the table and {@link verify}s against it, after any read already
   * running, so reads apply in the order they were asked for; callers while
   * a read waits to start share it. Proves nothing (and signals nothing on)
   * a read that can't finish within `boundMs` of this call, queueing
   * included, or that fails. A read that finishes with no caller still
   * waiting inside its deadline (on the monotonic clock, however their
   * timers fire) applies no ownership change: what it saw may be a later
   * group under a reused ID. Each expired caller lapses the bare
   * declarations made before its call (they lose leader-only proof, as on
   * a failed read); a declaration made after every caller joined keeps it.
   */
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
          this.read().catch(() => null),
          PROCESS_TABLE_READ_BOUND_MS,
          null,
        );
        // Only a caller still waiting and inside its deadline (its timer may
        // fire late) lets this read change ownership; every expired one
        // lapses what was declared before its call, first, and nothing else.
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

  /**
   * `read`'s result, or nothing proven once `ms` pass first. The deadline is
   * judged on the monotonic clock, never by whether the timer callback has
   * run yet (it can fire late, or early): a result reaching the caller past
   * its deadline proves nothing. A caller that expires lapses the bare
   * declarations made before its call, as a failed read does, so no later
   * read it shared (or a newer caller joined) proves them by leader alone.
   * A timer that fires before the deadline waits out the rest of it.
   */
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

  /** An expired caller lapses only the declarations made before its call. */
  private lapseFor(waiter: Waiter): void {
    this.lapse((group) => group.order <= waiter.declared);
  }

  /**
   * A host's whole teardown of its groups, in one owner's order: one read,
   * then SIGSTOP to every group it proves, before `stopOwner` (the caller's
   * own shutdown, which may signal members) runs; frozen members can't fork
   * or exit, so the one read after it records all of them. Then SIGKILL to
   * the groups that second read proves, and SIGCONT to those only after the
   * kill. The owner sees which groups were frozen before it stops. A failed
   * or late second read never borrows the SIGSTOP read's proof. Each read
   * is bounded by `boundMs`. The owner must bound its own shutdown.
   */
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
    // Nothing between the kill and this, so it rests on the same read.
    this.signal('SIGCONT', killed);
    return { frozen, killed };
  }

  /**
   * Sends `signal` to each of `proven` (the groups a {@link verify} just
   * proved) still owned. Never signals any other group. Returns the
   * signalled groups.
   */
  signal(signal: NodeJS.Signals, proven: readonly number[]): number[] {
    const signalled: number[] = [];
    for (const pgid of proven) {
      if (!this.groups.has(pgid)) continue;
      try {
        this.kill(-pgid, signal);
        signalled.push(pgid);
      } catch {
        // Drained since the read.
      }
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
    // Declared only: its leader must still lead it, unreaped.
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
