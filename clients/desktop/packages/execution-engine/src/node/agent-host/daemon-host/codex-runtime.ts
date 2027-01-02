import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ConnectedExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { AgentHostProcesses } from '@canopy/core-runtime/node/agent/process-pid-files';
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
import type { NoteCodexConfinedWrites } from '../../codex-runtime/confined-writes';
import type { CheckCodexSettings } from '../../codex-runtime/settings-check';
import {
  configureCodexRuntimeHostHooks,
  getCodexRuntimeHostHooks,
} from '../../codex-runtime/host-hooks';
import {
  createCodexRuntimeService,
  type CodexRuntimeService,
} from '../../codex-runtime/runtime-service';

export interface DaemonAgentHostCodexRuntime {
  acquire(): CodexRuntimeService;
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
const REFRESH_MS = 1_000;
const LEADERLESS_REFRESH_MS = 100;

export const DAEMON_AGENT_HOST_CODEX_SHUTDOWN_GRACE_MS = 600;
const STOP_SETTLE_MS = 100;
const STOP_SETTLE_TICK_MS = 25;

function createInstance(
  dataRoot: () => string,
  secureDataRoot?: string,
  read?: ProcessGroupTableReader,
  processes?: Pick<AgentHostProcesses, 'started'>,
  noteConfinedWrites?: NoteCodexConfinedWrites,
  checkSettings?: CheckCodexSettings,
): DaemonAgentHostCodexRuntimeInstance {
  let runtime: CodexRuntimeService | undefined;
  let registryBound = false;
  let shuttingDown: Promise<void> | undefined;
  const leaderless = new Set<number>();
  const leaders = new Map<number, ChildProcess>();
  const ownedGroups = new ProvenProcessGroups({
    max: EXECUTION_HOST_MAX_OWNED_GROUPS,
    log,
    read,
    onRefresh: ({ proven, gone }): void => {
      for (const pgid of gone) {
        leaderless.delete(pgid);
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

  async function refreshOwnedGroups(): Promise<number[]> {
    return (await ownedGroups.refresh()).proven;
  }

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

  function own(proc: ChildProcess): void {
    registerCodexAppServerProcess(proc);
    const recorded = processes?.started('codex_app_server', proc) ?? true;
    if (hostOperatingSystem() === 'win32' || proc.pid === undefined) {
      if (!recorded) proc.kill('SIGKILL');
      return;
    }
    const pgid = proc.pid;
    const unreaped = (): boolean =>
      proc.exitCode === null && proc.signalCode === null;
    if (
      recorded &&
      (leaders.has(pgid) || leaders.size < EXECUTION_HOST_MAX_OWNED_GROUPS) &&
      ownedGroups.declare(pgid, unreaped)
    ) {
      leaders.set(pgid, proc);
      leaderless.delete(pgid);
      ownExecutionHostProcessGroup(pgid, []);
      scheduleRefresh(0);
      return;
    }
    if (recorded)
      log(
        `Stopped Codex app-server ${pgid}: the host reached its limit of ${EXECUTION_HOST_MAX_OWNED_GROUPS} groups.`,
      );
    killUnreapedLeaderGroup(pgid);
    proc.kill('SIGKILL');
  }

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
      ...(noteConfinedWrites && { noteConfinedWrites }),
      ...(checkSettings && { checkSettings }),
      logAppServerStderr: (): void => {},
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

  const fallbackKills = new WeakSet<ChildProcess>();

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
      while (
        ownedGroups.size > 0 &&
        deadline - performance.now() >= 2 * STOP_SETTLE_TICK_MS
      ) {
        await sleep(STOP_SETTLE_TICK_MS, undefined, { ref: false });
        const left = deadline - performance.now();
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

export function createDaemonAgentHostCodexRuntime(options: {
  readonly dataRoot: string;
  readonly secureDataRoot?: string;
  readonly readProcessGroupTable?: ProcessGroupTableReader;
  readonly processes?: Pick<AgentHostProcesses, 'started'>;
  readonly noteConfinedWrites?: NoteCodexConfinedWrites;
  readonly checkSettings?: CheckCodexSettings;
}): DaemonAgentHostCodexRuntime {
  const instance = createInstance(
    () => options.dataRoot,
    options.secureDataRoot,
    options.readProcessGroupTable,
    options.processes,
    options.noteConfinedWrites,
    options.checkSettings,
  );
  return {
    acquire: () => instance.acquire(),
    shutdown: (graceMs) => instance.shutdown(graceMs),
  };
}

let processInstance: DaemonAgentHostCodexRuntimeInstance | undefined;
const hostProcess = (): DaemonAgentHostCodexRuntimeInstance =>
  (processInstance ??= createInstance(getCanopyDataDir));

export function ownDaemonAgentHostCodexAppServer(proc: ChildProcess): void {
  hostProcess().own(proc);
}

export function releaseDaemonAgentHostCodexAppServer(proc: ChildProcess): void {
  hostProcess().release(proc);
}

export function bindDaemonAgentHostCodexProcessRegistry(): void {
  hostProcess().bindRegistry();
}

export function acquireDaemonAgentHostCodexRuntime(): CodexRuntimeService {
  return hostProcess().acquire();
}

export function shutdownDaemonAgentHostCodexRuntime(
  graceMs: number = DAEMON_AGENT_HOST_CODEX_SHUTDOWN_GRACE_MS,
): Promise<void> {
  return hostProcess().shutdown(graceMs);
}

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
  channel.onDisconnect(() => stop(1));
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const)
    signals.once(signal, () => stop(0));
  stopRequests(() => stop(0));
}
