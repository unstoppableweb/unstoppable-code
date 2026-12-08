import type { RuntimeHealthCheck, RuntimeService } from '@canopy/core-runtime';
import {
  DAEMON_AGENT_HOST_PROTOCOL,
  isDaemonAgentHostReply,
  type DaemonAgentHostRequest,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import type {
  ExecutionHostBudget,
  OwnedExecutionHostPort,
} from '@canopy/core-platform/execution-host';
import { DAEMON_AGENT_HOST_ENTRY } from '@canopy/core-platform/execution-host/daemon-payload';

/** The agent worker's service, and its health check's name. */
export const DAEMON_AGENT_WORKER_SERVICE = 'worker.daemon.agent-host';

/** The reap-only host's limits; the provider runtimes come with S5c. */
export const DAEMON_AGENT_HOST_BUDGET: ExecutionHostBudget = {
  heapMb: 128,
  rssMb: 256,
};

export const DAEMON_AGENT_HOST_REAP_TIMEOUT_MS = 30_000;

export const DAEMON_AGENT_WORKER_REASONS = [
  /** Reaping at start. */
  'reaping',
  /** Reaped; no provider runtime is composed yet. */
  'providers_not_composed',
  /** The selecting rows refuse the daemon a PID file; nothing was launched. */
  'pid_rows_refused',
  /** The host answered that it could not reap. */
  'reap_failed',
  'reap_timed_out',
  /** The host ended before it answered. */
  'host_lost',
] as const;

export type DaemonAgentWorkerReason =
  (typeof DAEMON_AGENT_WORKER_REASONS)[number];

const MESSAGES: Record<DaemonAgentWorkerReason, string> = {
  reaping: 'The agent host is reaping what a previous start left running.',
  providers_not_composed:
    'The agent host reaped at start; this build composes no provider runtime.',
  pid_rows_refused:
    'The ownership rows refuse this daemon the agent PID files, so no agent host was launched.',
  reap_failed: 'The agent host could not reap at start.',
  reap_timed_out: 'The agent host did not finish reaping in time.',
  host_lost: 'The agent host ended before it finished reaping.',
};

export interface DaemonAgentWorkerOptions {
  readonly hosts: OwnedExecutionHostPort;
  readonly dataRoot: string;
  /** The rows that selected the agent host; the PID file writes answer to them. */
  readonly ownership: readonly StorageOwnershipRow[];
  readonly reapTimeoutMs?: number;
  /** Stops the host port's process services once the reap has settled. */
  readonly shutdown: () => Promise<void>;
}

interface Outcome {
  readonly reason: DaemonAgentWorkerReason;
  readonly reaped?: {
    readonly cliProcesses: number;
    readonly appServers: number;
  };
}

function reapOnce(
  options: DaemonAgentWorkerOptions,
  signal: AbortSignal,
): Promise<Outcome> {
  return new Promise((resolve) => {
    const host = options.hosts.launch({
      entry: DAEMON_AGENT_HOST_ENTRY,
      serviceName: 'Agent host',
      budget: DAEMON_AGENT_HOST_BUDGET,
    });
    let done = false;
    const finish = (outcome: Outcome): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const stop = (reason: DaemonAgentWorkerReason): void => {
      // A host still starting is killed as it starts, before it receives the
      // queued request.
      if (!host.kill()) host.once('spawn', () => host.kill());
      finish({ reason });
    };
    const onAbort = (): void => stop('host_lost');
    const timer = setTimeout(
      () => stop('reap_timed_out'),
      options.reapTimeoutMs ?? DAEMON_AGENT_HOST_REAP_TIMEOUT_MS,
    );
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
    host.on('message', (message) => {
      if (!isDaemonAgentHostReply(message)) {
        stop('reap_failed');
        return;
      }
      finish(
        message.kind === 'reaped'
          ? {
              reason: 'providers_not_composed',
              reaped: {
                cliProcesses: message.cliProcesses,
                appServers: message.appServers,
              },
            }
          : { reason: 'reap_failed' },
      );
    });
    host.on('exit', () => finish({ reason: 'host_lost' }));
    const request: DaemonAgentHostRequest = {
      protocol: DAEMON_AGENT_HOST_PROTOCOL,
      kind: 'reap',
      dataRoot: options.dataRoot,
    };
    host.postMessage(request);
  });
}

/**
 * The daemon's agent worker (CAN-6995 S5b): a separate agent host the daemon
 * launches through its execution host port. At start it reaps, without
 * blocking startup, the agent children a previous start left running, then
 * the host exits. It registers no `worker.agent.*` handler.
 */
export function createDaemonAgentWorker(
  options: DaemonAgentWorkerOptions,
): RuntimeService {
  let outcome: Outcome = { reason: 'reaping' };
  let reap: Promise<void> = Promise.resolve();
  const lifetime = new AbortController();
  return {
    name: DAEMON_AGENT_WORKER_SERVICE,
    plane: 'worker',
    required: false,
    start: (): void => {
      const cliPids = evaluateStorageWrite(
        'claude_process_pids',
        'daemon',
        options.ownership,
      );
      const appServerPids = evaluateStorageWrite(
        'codex_app_server_pids',
        'daemon',
        options.ownership,
      );
      if (!cliPids.allowed || !appServerPids.allowed) {
        outcome = { reason: 'pid_rows_refused' };
        return;
      }
      reap = reapOnce(options, lifetime.signal).then((result) => {
        outcome = result;
      });
    },
    health: (): RuntimeHealthCheck => ({
      name: DAEMON_AGENT_WORKER_SERVICE,
      status: 'warn',
      message: MESSAGES[outcome.reason],
      reason: outcome.reason,
      ...(outcome.reaped && { details: { ...outcome.reaped } }),
    }),
    stop: {
      5: async (): Promise<void> => {
        lifetime.abort();
        await reap;
        await options.hosts.shutdown();
        await options.shutdown();
      },
    },
  };
}
