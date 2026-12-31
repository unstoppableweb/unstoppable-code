import { execFile } from 'node:child_process';
import { join } from 'node:path';
import {
  PROCESS_TABLE_READ_BOUND_MS,
  ProvenProcessGroups,
  readProcessGroupTable,
  type ProcessGroupTable,
  type ProcessGroupTableReader,
} from '@canopy/core-platform/execution-host/process-group';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  onExecutionHostStopRequest,
  ownExecutionHostProcessGroup,
  releaseExecutionHostProcessGroup,
} from '@canopy/core-platform/execution-host/shell';
import type { TerminalPtyPort } from '@canopy/core-runtime/node/terminal';

function errnoCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function defaultExists(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    if (errnoCode(error) === 'ESRCH') return false;
    throw error;
  }
}

function assertPid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0)
    throw new Error('Invalid owned process id.');
}

export function windowsTaskkillPath(): string {
  return join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'taskkill.exe',
  );
}

export function createWindowsDrainOwned(
  opts: {
    readonly runTaskkill?: (pid: number) => Promise<boolean>;
    readonly isAlive?: (pid: number) => boolean;
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly timeoutMs?: number;
  } = {},
): (pid: number, isOwned: () => boolean) => Promise<void> {
  const runTaskkill =
    opts.runTaskkill ??
    ((pid): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        execFile(
          windowsTaskkillPath(),
          ['/pid', String(pid), '/t', '/f'],
          { windowsHide: true, timeout: 5_000 },
          (error) => resolve(error === null),
        );
      }));
  const isAlive = opts.isAlive ?? defaultExists;
  const now = opts.now ?? Date.now;
  const sleep =
    opts.sleep ??
    ((ms): Promise<void> => new Promise((r) => setTimeout(r, ms)));
  const timeoutMs = opts.timeoutMs ?? 5_000;
  return async (pid, isOwned): Promise<void> => {
    assertPid(pid);
    if (!isOwned()) throw new Error('The terminal process ownership changed.');
    const killedTree = await runTaskkill(pid);
    if (!killedTree) {
      throw new Error(
        'Windows terminal process-tree kill did not confirm cleanup.',
      );
    }
    const deadline = now() + timeoutMs;
    while (isOwned() && isAlive(pid)) {
      if (now() >= deadline)
        throw new Error('An owned terminal process did not exit.');
      await sleep(25);
    }
  };
}

export const TERMINAL_HOST_STOP_HANDSHAKE_BOUND_MS = 750;

export interface TerminalHostProcessGroupTracker {
  readonly wrapPty: (pty: TerminalPtyPort) => TerminalPtyPort;
  readonly proveProcessGroup: (
    pid: number,
  ) => Promise<ReadonlyArray<readonly [number, string]>>;
  readonly releaseDrained: (pid: number) => void;
  readonly flushBeforeStop: (boundMs?: number) => Promise<void>;
}

export function armTerminalHostStopHandshake(
  tracker: Pick<TerminalHostProcessGroupTracker, 'flushBeforeStop'>,
  opts: {
    readonly platform?: NodeJS.Platform;
    readonly onStopRequest?: (listener: () => void) => boolean;
    readonly exit?: (code: number) => void;
    readonly boundMs?: number;
  } = {},
): boolean {
  const os = opts.platform ?? hostOperatingSystem();
  if (os !== 'linux' && os !== 'darwin') return false;
  const register = opts.onStopRequest ?? onExecutionHostStopRequest;
  const exit =
    opts.exit ??
    ((code: number): void => {
      process.exit(code);
    });
  const boundMs = opts.boundMs ?? TERMINAL_HOST_STOP_HANDSHAKE_BOUND_MS;
  let stopping = false;
  return register(() => {
    if (stopping) return;
    stopping = true;
    void tracker
      .flushBeforeStop(boundMs)
      .catch(() => undefined)
      .finally(() => exit(0));
  });
}

export function createTerminalHostProcessGroupTracker(
  opts: {
    readonly platform?: NodeJS.Platform;
    readonly read?: ProcessGroupTableReader;
    readonly ownGroup?: (
      pgid: number,
      members: ReadonlyArray<readonly [number, string]>,
    ) => boolean;
    readonly releaseGroup?: (pgid: number) => boolean;
    readonly log?: (message: string) => void;
    readonly handoffReadAttempts?: number;
    readonly handoffRetryDelayMs?: number;
  } = {},
): TerminalHostProcessGroupTracker {
  const os = opts.platform ?? hostOperatingSystem();
  const posix = os === 'linux' || os === 'darwin';
  const ownGroup = opts.ownGroup ?? ownExecutionHostProcessGroup;
  const releaseGroup = opts.releaseGroup ?? releaseExecutionHostProcessGroup;
  const readTable: ProcessGroupTableReader =
    opts.read ??
    ((): Promise<ProcessGroupTable | null> => readProcessGroupTable());
  const handoffReadAttempts = Math.max(1, opts.handoffReadAttempts ?? 2);
  const handoffRetryDelayMs = Math.max(0, opts.handoffRetryDelayMs ?? 25);
  interface ActiveLifetime {
    exited: boolean;
    handoffPending: boolean;
    handoffUnresolved: boolean;
    drained: boolean;
    leaderStart?: string;
    handoffPromise?: Promise<void>;
  }
  const activeLifetimes = new Map<number, ActiveLifetime>();
  const pendingProofs = new Map<number, Promise<unknown>>();
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const hasUnresolvedHandoffs = (): boolean => {
    for (const life of activeLifetimes.values()) {
      if (!life.drained && life.handoffUnresolved) return true;
    }
    return false;
  };
  const hasPeriodicWork = (): boolean =>
    groups.size > 0 || hasUnresolvedHandoffs();
  const clearRefreshTimerIfIdle = (): void => {
    if (!hasPeriodicWork() && refreshTimer !== undefined) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
  };
  const scheduleRefresh = (): void => {
    if (refreshTimer !== undefined || !hasPeriodicWork()) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      if (!hasPeriodicWork()) return;
      const recoveries: Promise<unknown>[] = [];
      for (const [pid, life] of activeLifetimes) {
        if (!life.drained && life.handoffUnresolved && !life.handoffPromise) {
          life.handoffPending = true;
          const recovery = handoffOnLeaderExit(pid, life, 1);
          life.handoffPromise = recovery;
          recoveries.push(recovery);
        }
      }
      const tick = async (): Promise<void> => {
        if (recoveries.length > 0) await Promise.allSettled(recoveries);
        if (groups.size > 0) await groups.refresh().catch(() => undefined);
      };
      void tick().finally(() => {
        if (hasPeriodicWork()) scheduleRefresh();
      });
    }, 100);
    refreshTimer.unref?.();
  };
  const groups = new ProvenProcessGroups({
    max: 256,
    log: opts.log ?? ((): void => undefined),
    read: readTable,
    onRefresh: ({ proven, gone }): void => {
      for (const pgid of gone) {
        const life = activeLifetimes.get(pgid);
        if (
          life &&
          !life.drained &&
          (!life.exited || life.handoffPending || life.handoffUnresolved)
        ) {
          continue;
        }
        activeLifetimes.delete(pgid);
        releaseGroup(pgid);
      }
      for (const pgid of proven) {
        const members = groups.members(pgid);
        const life = activeLifetimes.get(pgid);
        if (life) {
          const leaderStart = members.find(
            ([memberPid]) => memberPid === pgid,
          )?.[1];
          if (leaderStart !== undefined) life.leaderStart = leaderStart;
        }
        ownGroup(pgid, members);
      }
      clearRefreshTimerIfIdle();
    },
  });
  const readBounded = (pid: number): Promise<ProcessGroupTable | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      readTable([pid]).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PROCESS_TABLE_READ_BOUND_MS);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  };
  const readHandoffTable = async (
    pid: number,
    life: ActiveLifetime,
    attempts: number,
  ): Promise<ProcessGroupTable | null> => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const snapshot = await readBounded(pid);
      if (snapshot !== null) return snapshot;
      if (activeLifetimes.get(pid) !== life || life.drained) return null;
      if (attempt + 1 < attempts && handoffRetryDelayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, handoffRetryDelayMs);
          timer.unref?.();
        });
        if (activeLifetimes.get(pid) !== life || life.drained) return null;
      }
    }
    return null;
  };
  const handoffOnLeaderExit = async (
    pid: number,
    life: ActiveLifetime,
    attempts = handoffReadAttempts,
  ): Promise<void> => {
    try {
      if (activeLifetimes.get(pid) !== life || life.drained) return;
      const leaderStart =
        life.leaderStart ??
        groups.members(pid).find(([memberPid]) => memberPid === pid)?.[1];
      const table = await readHandoffTable(pid, life, attempts);
      if (activeLifetimes.get(pid) !== life || life.drained) return;
      if (table === null) {
        life.handoffPending = false;
        life.handoffUnresolved = true;
        scheduleRefresh();
        return;
      }
      life.handoffUnresolved = false;
      const current = table.get(pid);
      if (current && current.size > 0) {
        const currentLeaderStart = current.get(pid);
        const recycledLeader =
          currentLeaderStart !== undefined &&
          (leaderStart === undefined || currentLeaderStart !== leaderStart);
        if (!recycledLeader) {
          const surviving = [...current.entries()];
          if (groups.adopt(pid, surviving)) {
            life.handoffPending = false;
            ownGroup(pid, groups.members(pid));
            scheduleRefresh();
            return;
          }
        }
      }
      life.handoffPending = false;
      groups.release(pid);
      activeLifetimes.delete(pid);
      releaseGroup(pid);
      clearRefreshTimerIfIdle();
    } finally {
      life.handoffPending = false;
      life.handoffPromise = undefined;
    }
  };

  return {
    wrapPty: (pty): TerminalPtyPort => {
      if (!posix) return pty;
      return {
        spawn: (file, args, spawnOptions) => {
          const proc = pty.spawn(file, args, spawnOptions);
          const pid = proc.pid;
          if (Number.isSafeInteger(pid) && pid > 1) {
            const life: ActiveLifetime = {
              exited: false,
              handoffPending: false,
              handoffUnresolved: false,
              drained: false,
            };
            if (
              (activeLifetimes.has(pid) || activeLifetimes.size < 256) &&
              groups.declare(pid, () => !life.exited)
            ) {
              const prior = activeLifetimes.get(pid);
              if (prior) prior.drained = true;
              activeLifetimes.set(pid, life);
              ownGroup(pid, []);
              proc.onExit(() => {
                life.exited = true;
                if (activeLifetimes.get(pid) !== life || life.drained) return;
                life.handoffPending = true;
                const handoff = handoffOnLeaderExit(pid, life);
                life.handoffPromise = handoff;
                void handoff;
              });
              const proof = groups
                .refresh()
                .catch(() => ({ proven: [], gone: [] }))
                .finally(() => {
                  if (pendingProofs.get(pid) === proof)
                    pendingProofs.delete(pid);
                  if (hasPeriodicWork()) scheduleRefresh();
                });
              pendingProofs.set(pid, proof);
            }
          }
          return proc;
        },
      };
    },
    proveProcessGroup: async (
      pid,
    ): Promise<ReadonlyArray<readonly [number, string]>> => {
      if (!posix || !Number.isSafeInteger(pid) || pid <= 1) return [];
      const existing = groups.members(pid);
      if (existing.length > 0) return existing;
      const pending = pendingProofs.get(pid);
      if (pending) await pending;
      const handoff = activeLifetimes.get(pid)?.handoffPromise;
      if (handoff) await handoff;
      if (groups.members(pid).length === 0 && groups.has(pid))
        await groups.refresh().catch(() => undefined);
      return groups.members(pid);
    },
    releaseDrained: (pid): void => {
      if (!posix || !Number.isSafeInteger(pid) || pid <= 1) return;
      const life = activeLifetimes.get(pid);
      if (life) {
        life.drained = true;
        life.handoffUnresolved = false;
      }
      activeLifetimes.delete(pid);
      groups.release(pid);
      releaseGroup(pid);
      clearRefreshTimerIfIdle();
    },
    flushBeforeStop: async (
      boundMs = TERMINAL_HOST_STOP_HANDSHAKE_BOUND_MS,
    ): Promise<void> => {
      if (!posix) return;
      const deadline = Date.now() + Math.max(0, boundMs);
      const remaining = (): number => Math.max(0, deadline - Date.now());
      const waitBounded = (work: Promise<unknown>): Promise<boolean> => {
        const left = remaining();
        if (left <= 0) return Promise.resolve(false);
        let timer: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([
          work.then(
            () => true,
            () => true,
          ),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), left);
            timer.unref?.();
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
      };
      const attemptedRecovery = new Set<ActiveLifetime>();
      const collectInFlight = (): Promise<unknown>[] => {
        const work: Promise<unknown>[] = [...pendingProofs.values()];
        for (const [pid, life] of activeLifetimes) {
          if (life.drained) continue;
          if (life.handoffPromise) work.push(life.handoffPromise);
          else if (life.handoffUnresolved && !attemptedRecovery.has(life)) {
            attemptedRecovery.add(life);
            life.handoffPending = true;
            const recovery = handoffOnLeaderExit(pid, life, 1);
            life.handoffPromise = recovery;
            work.push(recovery);
          }
        }
        return work;
      };
      let refreshedLive = false;
      while (remaining() > 0) {
        const inFlight = collectInFlight();
        if (inFlight.length > 0) {
          if (!(await waitBounded(Promise.allSettled(inFlight)))) return;
          continue;
        }
        if (!refreshedLive && groups.size > 0) {
          refreshedLive = true;
          if (
            !(await waitBounded(
              groups.refresh(
                Math.min(PROCESS_TABLE_READ_BOUND_MS, remaining()),
              ),
            ))
          )
            return;
          continue;
        }
        break;
      }
    },
  };
}
