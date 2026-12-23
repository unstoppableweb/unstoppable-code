import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ConnectedExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  killUnreapedLeaderGroup,
  PROCESS_TABLE_READ_BOUND_MS,
  ProvenProcessGroups,
  type ProcessGroupTableReader,
} from '@canopy/core-platform/execution-host/process-group';
import {
  EXECUTION_HOST_MAX_OWNED_GROUPS,
  onExecutionHostStopRequest,
  ownExecutionHostProcessGroup,
  releaseExecutionHostProcessGroup,
} from '@canopy/core-platform/execution-host/shell';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import {
  configureCodexAppServerProcessRegistry,
  registerCodexAppServerProcess,
  terminateAllCodexAppServerProcesses,
  unregisterCodexAppServerProcess,
} from '@canopy/execution-engine/node/agent-host/process/codex-app-server-process-registry';
import { killChildProcessGroup } from '@canopy/execution-engine/node/lib/process-kill';
import { CodexCapabilityStore } from '../../codex-runtime/capability-store';
import { daemonHostSandboxDeniedReadPaths } from '../../codex-runtime/confined-sandbox';
import {
  configureCodexRuntimeHostHooks,
  getCodexRuntimeHostHooks,
} from '../../codex-runtime/host-hooks';
import {
  createCodexRuntimeService,
  type CodexRuntimeService,
} from '../../codex-runtime/runtime-service';

/*
 * Each serving agent host's Codex runtime (CAN-9909 B2c), created at its
 * first Codex helper run. Report-only helpers register no stdio MCP route,
 * so the MCP launcher is never run; it names this host's own executable so
 * a route registered by mistake can't launch anything else. App-servers it
 * starts join this host's in-memory app-server registry and are children of
 * this host, the daemon's execution host process.
 *
 * App-servers are spawned detached, in their own process group, so they
 * outlive this host unless it stops them. On POSIX the host owns each
 * app-server's process group, not just its leader: a group stays owned until
 * no member is left, since a leader that exits on SIGTERM can leave children
 * running in it. A group is declared as its leader spawns, then only ever
 * signalled while it is proven to be the one this host started
 * by a fresh table read or its own unreaped child. An empty group's ID
 * can come back as an unrelated group, which is never signalled. Each group's
 * member list is refreshed at once, then every second (every 100 ms once its
 * leader is gone), so a member started later keeps the proof. At most
 * {@link EXECUTION_HOST_MAX_OWNED_GROUPS} groups are owned: past that a new
 * app-server is killed at once and logged, which fails the run. The host's
 * teardown (`shutdownDaemonAgentHostCodexRuntime`) is the one owner of every
 * signal to the groups once it starts: it freezes (SIGSTOP) every proven
 * group before the runtime's own shutdown can SIGTERM a leader, so no member
 * forks or exits unrecorded, then re-reads once and SIGKILLs (then SIGCONTs)
 * what that read proves (`ProvenProcessGroups.freezeAndKill`), and again on
 * each fresh read that still proves a group, within the same time budget,
 * since a read past its bound proves nothing. If either read misses a
 * group, the host can still kill it while its own leader pins the ID.
 * Each group is tied to its app-server by PID and, once read, start time.
 * A later app-server given the same PID never inherits the old group.
 * Under the execution host shell each owned group is also declared
 * to the shell as it spawns and again with its proven members, and the shell
 * SIGKILLs the groups it can still prove whenever the entry ends (a memory
 * limit included). An
 * app-server that crashes is the runtime's to supervise: its connection
 * fails the running requests, so the helper fails with its fixed message,
 * unregisters the process, and the next helper run spawns a fresh
 * app-server.
 */

/**
 * One serving host's Codex runtime and the app-server groups it owns
 * (CAN-9909 8a-H). The core daemon serves its agent host in process and
 * starts a host per serve, so each host gets its own instance: a stopped
 * instance is never handed out again, and the next host's instance starts
 * fresh. It installs no signal handler and never exits the process.
 */
export interface DaemonAgentHostCodexRuntime {
  /** The runtime, created at the first call; throws once shutting down. */
  acquire(): CodexRuntimeService;
  /** Stops the runtime and every app-server it started. Never rejects. */
  shutdown(graceMs?: number): Promise<void>;
}

interface DaemonAgentHostCodexRuntimeInstance extends DaemonAgentHostCodexRuntime {
  own(proc: ChildProcess): void;
  release(proc: ChildProcess): void;
  bindRegistry(): void;
}

const log = (message: string): void => {
  // eslint-disable-next-line no-console
  console.warn('[agent-host codex]', message);
};
/** How often owned groups are re-proven, and once a leader is gone. */
const REFRESH_MS = 1_000;
const LEADERLESS_REFRESH_MS = 100;

/**
 * How long the teardown waits for the runtime's own shutdown. With the two
 * bounded reads around it ({@link PROCESS_TABLE_READ_BOUND_MS} each) and the
 * settle wait below, the teardown stays under the shell's stop handshake
 * (1.5 s), itself under the supervisor's 2 s TERM-to-KILL grace, so the
 * SIGKILL runs before the host is killed.
 */
export const DAEMON_AGENT_HOST_CODEX_SHUTDOWN_GRACE_MS = 600;
/** The wait for killed members to leave, so their records are released. */
const STOP_SETTLE_MS = 100;
/** The pause before each read while the teardown waits for groups to drain. */
const STOP_SETTLE_TICK_MS = 25;

function createInstance(
  dataRoot: () => string,
  secureDataRoot?: string,
  read?: ProcessGroupTableReader,
): DaemonAgentHostCodexRuntimeInstance {
  let runtime: CodexRuntimeService | undefined;
  let registryBound = false;
  let shuttingDown: Promise<void> | undefined;
  /** Owned groups whose leader exited with members left. */
  const leaderless = new Set<number>();
  /** Each owned group's app-server: the one that declared it, by identity. */
  const leaders = new Map<number, ChildProcess>();
  /**
   * POSIX: the process groups of app-servers this host started. Every read
   * tells the shell each proven group's current members and releases the
   * drained or unprovable ones.
   */
  const ownedGroups = new ProvenProcessGroups({
    max: EXECUTION_HOST_MAX_OWNED_GROUPS,
    log,
    read,
    onRefresh: ({ proven, gone }): void => {
      for (const pgid of gone) {
        leaderless.delete(pgid);
        // An incomplete table can drop a group even before shutdown.
        // Keep the child handle until exit, independently of table proof.
        const leader = leaders.get(pgid);
        if (!leader || leader.exitCode !== null || leader.signalCode !== null)
          leaders.delete(pgid);
        releaseExecutionHostProcessGroup(pgid);
      }
      for (const pgid of proven)
        ownExecutionHostProcessGroup(pgid, ownedGroups.members(pgid));
    },
  });
  let refreshTimer: NodeJS.Timeout | undefined;

  /** Re-proves every owned group against one bounded read of the table. */
  async function refreshOwnedGroups(): Promise<number[]> {
    return (await ownedGroups.refresh()).proven;
  }

  /** Arms the next refresh: at once for a new group, then on the cadence. */
  function scheduleRefresh(delayMs?: number): void {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    if (ownedGroups.size === 0 || shuttingDown) return;
    refreshTimer = setTimeout(
      () => {
        refreshTimer = undefined;
        void refreshOwnedGroups()
          .catch(() => [])
          .then(() => scheduleRefresh());
      },
      delayMs ?? (leaderless.size > 0 ? LEADERLESS_REFRESH_MS : REFRESH_MS),
    ).unref();
  }

  /**
   * The runtime's process-owner hook in a serving host: registers the
   * app-server and, on POSIX, declares its detached process group (its PID)
   * here and to the shell before anything else runs, then proves it on the
   * next refresh. An app-server past the group cap is killed at once, which
   * fails the run; nothing is left unowned.
   */
  function own(proc: ChildProcess): void {
    registerCodexAppServerProcess(proc);
    if (hostOperatingSystem() === 'win32' || proc.pid === undefined) return;
    const pgid = proc.pid;
    // This vetoes a bare declaration once Node reports exit. The two
    // fields alone are insufficient to signal outside the check phase.
    const unreaped = (): boolean =>
      proc.exitCode === null && proc.signalCode === null;
    if (
      (leaders.has(pgid) || leaders.size < EXECUTION_HOST_MAX_OWNED_GROUPS) &&
      ownedGroups.declare(pgid, unreaped)
    ) {
      leaders.set(pgid, proc);
      leaderless.delete(pgid);
      ownExecutionHostProcessGroup(pgid, []);
      scheduleRefresh(0);
      return;
    }
    log(
      `Stopped Codex app-server ${pgid}: the host reached its limit of ${EXECUTION_HOST_MAX_OWNED_GROUPS} groups.`,
    );
    // startProcess calls this hook synchronously after spawn, before
    // libuv can reap this child, even if we spawned inside an exit handler.
    killUnreapedLeaderGroup(pgid);
    proc.kill('SIGKILL');
  }

  /**
   * Unregisters an exited app-server. Its group stays owned while a recorded
   * member is left, rechecked every 100 ms until it drains; the teardown stops
   * what is left.
   */
  function release(proc: ChildProcess): void {
    unregisterCodexAppServerProcess(proc);
    if (proc.pid === undefined || leaders.get(proc.pid) !== proc) return;
    if (!ownedGroups.has(proc.pid)) {
      leaders.delete(proc.pid);
      return;
    }
    leaderless.add(proc.pid);
    scheduleRefresh(LEADERLESS_REFRESH_MS);
  }

  /**
   * The connection's hook for an exited app-server's group: signals it only
   * while it is still the group this app-server declared (not one a later
   * app-server given the same PID declared) and a fresh bounded read proves
   * it. Once the teardown starts it does nothing: the teardown owns every
   * signal to the groups.
   */
  async function signalExitedAppServerGroup(
    proc: ChildProcess,
    signal: NodeJS.Signals,
  ): Promise<void> {
    const pid = proc.pid;
    const owns = (): boolean =>
      !shuttingDown && pid !== undefined && leaders.get(pid) === proc;
    if (hostOperatingSystem() === 'win32' || !owns()) return;
    const { proven } = await ownedGroups.refresh();
    if (!owns()) return;
    ownedGroups.signal(
      signal,
      proven.filter((pgid) => pgid === pid),
    );
  }

  /**
   * Binds the app-server registry's group kill in a serving host. A serving
   * host persists no PID file: the daemon keeps the agent host's slice of the
   * PID files, and this host stops its own app-servers on its teardown.
   */
  function bindRegistry(): void {
    if (registryBound) return;
    registryBound = true;
    configureCodexAppServerProcessRegistry({
      store: {
        read: () =>
          Promise.reject(new Error('A serving host keeps no PID file.')),
        write: () => Promise.resolve(),
      },
      killChildProcessGroup,
    });
  }

  function acquire(): CodexRuntimeService {
    if (shuttingDown)
      throw new Error('The agent host Codex runtime is shutting down.');
    if (runtime) return runtime;
    bindRegistry();
    const root = dataRoot();
    configureCodexRuntimeHostHooks({
      ...getCodexRuntimeHostHooks(),
      clientInfo: () => ({
        name: 'canopy-daemon-agent-host',
        title: null,
        version: '1',
      }),
      registerProcessOwner: own,
      unregisterProcessOwner: release,
      signalExitedAppServerGroup,
      // An app-server's stderr can name the routed request URL, whose path
      // carries the route capability; the host logs none of it.
      logAppServerStderr: (): void => {},
      // Report-only helpers can't read any chat's agent secrets or the
      // server vault key.
      sandboxDeniedReadPaths: () =>
        daemonHostSandboxDeniedReadPaths(root, {
          ...(secureDataRoot !== undefined && { secureDataRoot }),
        }),
    });
    runtime = createCodexRuntimeService({
      capabilityStore: new CodexCapabilityStore(root),
      mcpLauncher: { command: process.execPath, args: [] },
    });
    return runtime;
  }

  // A missed freeze and a missed kill can concern the same child.
  const fallbackKills = new WeakSet<ChildProcess>();

  /**
   * libuv reaps a batch before delivering exit callbacks. Even a microtask
   * between callbacks can see two null fields for a PID already reused.
   * In the check phase that batch has finished. Check and signal together
   * before libuv can reap again. A reaped leader needs fresh table proof
   * from a surviving member. Without it, children can survive or stay frozen.
   */
  function killMissedGroups(handled: readonly number[]): Promise<void> {
    const missed = [...leaders].filter(
      ([pgid, proc]) => !handled.includes(pgid) && !fallbackKills.has(proc),
    );
    if (missed.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      setImmediate(() => {
        for (const [pgid, proc] of missed) {
          if (
            leaders.get(pgid) !== proc ||
            proc.exitCode !== null ||
            proc.signalCode !== null
          )
            continue;
          killUnreapedLeaderGroup(pgid, 'SIGCONT');
          fallbackKills.add(proc);
        }
        resolve();
      });
    });
  }

  /**
   * Freeze proven groups before runtime shutdown, then kill on fresh proof.
   * Cover missed groups before SIGTERM can orphan children and again after
   * the kill read so a stopped leader can't strand its group. On win32 use
   * the runtime and registry sweep. Idempotent and never rejects.
   */
  function shutdown(
    graceMs: number = DAEMON_AGENT_HOST_CODEX_SHUTDOWN_GRACE_MS,
  ): Promise<void> {
    shuttingDown ??= (async (): Promise<void> => {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
      const current = runtime;
      runtime = undefined;
      if (!current && !registryBound && leaders.size === 0) return;
      const stopRuntime = async (): Promise<void> => {
        if (current)
          await Promise.race([
            current.shutdown().catch(() => undefined),
            sleep(graceMs, undefined, { ref: false }),
          ]);
      };
      if (hostOperatingSystem() === 'win32') {
        await stopRuntime();
        if (registryBound)
          await terminateAllCodexAppServerProcesses(graceMs).catch(
            () => undefined,
          );
        return;
      }
      // The whole teardown keeps to the budget of one pass at its slowest:
      // two bounded reads, the runtime's grace and the settle wait.
      const deadline =
        performance.now() +
        2 * PROCESS_TABLE_READ_BOUND_MS +
        graceMs +
        STOP_SETTLE_MS;
      const { killed } = await ownedGroups
        .freezeAndKill(async (frozen) => {
          await killMissedGroups(frozen);
          await stopRuntime();
        }, PROCESS_TABLE_READ_BOUND_MS)
        .catch(() => ({ killed: [] }));
      await killMissedGroups(killed);
      // Allow killed members to drain. Fresh reads can still prove a
      // surviving member after its leader exits. Reserve time for both
      // the pause and the read within the original deadline.
      while (
        ownedGroups.size > 0 &&
        deadline - performance.now() >= 2 * STOP_SETTLE_TICK_MS
      ) {
        await sleep(STOP_SETTLE_TICK_MS, undefined, { ref: false });
        const left = deadline - performance.now();
        // Too little time left for a read to finish.
        if (left < STOP_SETTLE_TICK_MS) break;
        const { proven } = await ownedGroups
          .refresh(Math.min(PROCESS_TABLE_READ_BOUND_MS, left))
          .catch(() => ({ proven: [] }));
        ownedGroups.signal('SIGCONT', ownedGroups.signal('SIGKILL', proven));
      }
      leaderless.clear();
    })();
    return shuttingDown;
  }

  return {
    acquire,
    shutdown,
    own,
    release,
    bindRegistry,
  };
}

/**
 * A Codex runtime for one in-process serving host (CAN-9909 8a-H), on the
 * daemon's own data root and, when given, its resolved secure data root.
 */
export function createDaemonAgentHostCodexRuntime(options: {
  readonly dataRoot: string;
  readonly secureDataRoot?: string;
  /** Injected by teardown tests to control the bounded reads. */
  readonly readProcessGroupTable?: ProcessGroupTableReader;
}): DaemonAgentHostCodexRuntime {
  const instance = createInstance(
    () => options.dataRoot,
    options.secureDataRoot,
    options.readProcessGroupTable,
  );
  return {
    acquire: () => instance.acquire(),
    shutdown: (graceMs) => instance.shutdown(graceMs),
  };
}

/*
 * The agent host process's own instance (daemon-host/entry.ts): one host
 * process serves one daemon start, so one instance serves its whole life.
 */
let processInstance: DaemonAgentHostCodexRuntimeInstance | undefined;
const hostProcess = (): DaemonAgentHostCodexRuntimeInstance =>
  (processInstance ??= createInstance(getCanopyDataDir));

/** The agent host process's app-server owner hook (see the instance's). */
export function ownDaemonAgentHostCodexAppServer(proc: ChildProcess): void {
  hostProcess().own(proc);
}

/** The agent host process's app-server release hook. */
export function releaseDaemonAgentHostCodexAppServer(proc: ChildProcess): void {
  hostProcess().release(proc);
}

/** Binds the app-server registry's group kill in the agent host process. */
export function bindDaemonAgentHostCodexProcessRegistry(): void {
  hostProcess().bindRegistry();
}

export function acquireDaemonAgentHostCodexRuntime(): CodexRuntimeService {
  return hostProcess().acquire();
}

/** Stops the agent host process's Codex runtime (see the instance's). */
export function shutdownDaemonAgentHostCodexRuntime(
  graceMs: number = DAEMON_AGENT_HOST_CODEX_SHUTDOWN_GRACE_MS,
): Promise<void> {
  return hostProcess().shutdown(graceMs);
}

/**
 * Stops this host's app-servers before the host exits: when the daemon
 * stops the host (SIGTERM, SIGHUP, SIGINT) or the host loses its channel.
 * Without it a detached app-server would outlive the host as an orphan.
 * Under the execution host shell the entry runs on a worker thread, which
 * receives no signals: the shell's stop request stands in for them, and the
 * shell waits for this teardown before it terminates the thread. Only a
 * separate agent host process installs it; a host served inside the daemon
 * stops through its own instance instead.
 */
export function installDaemonAgentHostCodexTeardown(
  channel: Pick<ConnectedExecutionHostChannel, 'onDisconnect'>,
  exit: (code: number) => void = (code) => process.exit(code),
  signals: {
    once(signal: NodeJS.Signals, listener: () => void): unknown;
  } = process,
  stopRequests: (listener: () => void) => boolean = onExecutionHostStopRequest,
): void {
  let stopping = false;
  const stop = (code: number): void => {
    if (stopping) return;
    stopping = true;
    void shutdownDaemonAgentHostCodexRuntime().finally(() => exit(code));
  };
  // Losing the daemon without being asked to exit is not success.
  channel.onDisconnect(() => stop(1));
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const)
    signals.once(signal, () => stop(0));
  stopRequests(() => stop(0));
}
