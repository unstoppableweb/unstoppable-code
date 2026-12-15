import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ConnectedExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import {
  createDaemonAgentHostCodexRuntime,
  type DaemonAgentHostCodexRuntime,
} from './codex-runtime';
import {
  createClaudeHelperHarness,
  createCodexHelperHarness,
  createDaemonHelperHarness,
  restrictCodexHelperRuntime,
  type DaemonHelperClaudeSpawn,
} from './helper-runner';
import {
  serveDaemonAgentHost,
  type DaemonAgentHelperHarness,
  type DaemonAgentHostServeOptions,
} from './server';

/*
 * The daemon agent host served inside the core daemon (CAN-9909 8a-H), the
 * in-process twin of daemon-host/entry.ts. The core daemon starts one per
 * reap and per serving host over an in-process channel; production runs no
 * agent host process. The daemon's process env is not the agent env here,
 * so each provider's child env goes through one choke point: the Claude CLI
 * is spawned from the filtered agent env, and every Codex helper thread
 * runs on the restricted spawn profile. Provider CLIs are the daemon's own
 * children; no signal handler is installed and the process is never exited.
 *
 * The host stops when the daemon kills it (its channel disconnects) or when
 * it exits itself (after a reap): it aborts every helper run, waits a
 * bounded time for them to settle, stops its own Codex runtime and the
 * app-servers it started, SIGKILLs any Claude CLI still running, and only
 * then reports its exit.
 */

/** How long a stopping host waits for its helper runs to settle. */
export const IN_PROCESS_DAEMON_AGENT_HOST_TEARDOWN_GRACE_MS = 2_000;

export interface InProcessDaemonAgentHostOptions {
  readonly channel: ConnectedExecutionHostChannel;
  /** The daemon's data root: the Codex runtime's capability store. */
  readonly dataRoot: string;
  readonly os: 'darwin' | 'linux' | 'win32';
  /** The filtered agent env the daemon launched this host with. */
  readonly environment: Readonly<Record<string, string>>;
  /** Tests only: the helper runners in place of the provider ones. */
  readonly helpers?: DaemonAgentHelperHarness;
  /** Tests only: what serves the channel in place of the production host. */
  readonly serve?: (
    channel: ConnectedExecutionHostChannel,
    options: DaemonAgentHostServeOptions,
  ) => void;
  /** Tests only: this host's Codex runtime. */
  readonly codex?: DaemonAgentHostCodexRuntime;
  /** Tests only: how Claude CLIs start. */
  readonly spawn?: DaemonHelperClaudeSpawn;
  readonly teardownGraceMs?: number;
}

/** Starts one in-process host on `channel`; it stops itself as above. */
export function startInProcessDaemonAgentHost(
  options: InProcessDaemonAgentHostOptions,
): void {
  const { channel } = options;
  const lifetime = new AbortController();
  const running = new Set<Promise<unknown>>();
  const children = new Set<ChildProcess>();
  const codex =
    options.codex ??
    createDaemonAgentHostCodexRuntime({ dataRoot: options.dataRoot });
  const base =
    options.helpers ??
    createDaemonHelperHarness({
      claude: createClaudeHelperHarness({
        environment: options.environment,
        os: options.os,
        track: (child) => {
          children.add(child);
          child.once('exit', () => children.delete(child));
        },
        ...(options.spawn && { spawn: options.spawn }),
      }),
      codex: createCodexHelperHarness(() =>
        restrictCodexHelperRuntime(codex.acquire()),
      ),
    });
  // Every run also ends with the host, and the teardown waits for it.
  const helpers: DaemonAgentHelperHarness = {
    run(input) {
      if (lifetime.signal.aborted)
        return Promise.reject(new Error('The agent host is stopping.'));
      const run = base.run({
        ...input,
        signal: AbortSignal.any([input.signal, lifetime.signal]),
      });
      const settled = run.then(
        () => undefined,
        () => undefined,
      );
      running.add(settled);
      void settled.then(() => running.delete(settled));
      return run;
    },
    ...(base.usageOf && { usageOf: base.usageOf.bind(base) }),
  };

  let stopping = false;
  const stop = async (code: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    lifetime.abort();
    const grace =
      options.teardownGraceMs ?? IN_PROCESS_DAEMON_AGENT_HOST_TEARDOWN_GRACE_MS;
    await Promise.race([
      Promise.all([...running]),
      sleep(grace, undefined, { ref: false }),
    ]);
    await codex.shutdown().catch(() => undefined);
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
    channel.exit(code);
  };
  // Losing the daemon without being asked to exit is not success.
  channel.onDisconnect(() => void stop(1));
  // The host's own exit (after a reap) takes the same teardown first.
  const served: ConnectedExecutionHostChannel = {
    postMessage: (message) => channel.postMessage(message),
    on: (event, listener) => channel.on(event, listener),
    once: (event, listener) => channel.once(event, listener),
    exit: (code) => void stop(code),
    congested: () => channel.congested(),
    onceDrained: (listener) => channel.onceDrained(listener),
    onDisconnect: (handler) => channel.onDisconnect(handler),
  };
  (options.serve ?? serveDaemonAgentHost)(served, {
    helpers,
    signal: lifetime.signal,
  });
}
