import { createDaemonSubagentHarness } from './subagent-harness';
import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ConnectedExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import type { CanopyAgentCustodyMode } from '@canopy/protocol/canopy-core';
import { CodexCapabilityStore } from '../../codex-runtime/capability-store';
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
  createCodexTurnHarness,
  type CodexTurnHarnessOptions,
} from './codex-turn-harness';
import {
  serveDaemonAgentHost,
  type DaemonAgentHelperHarness,
  type DaemonAgentHostServeOptions,
  type DaemonAgentTurnHarness,
} from './server';

/*
 * The daemon agent host served inside the core daemon (CAN-9909 8a-H), the
 * in-process twin of daemon-host/entry.ts. The core daemon starts one per
 * reap and per serving host over an in-process channel; production runs no
 * agent host process. The daemon's process env is not the agent env here,
 * so each provider's child env goes through one choke point: the Claude CLI
 * is spawned from the filtered agent env, and every Codex helper thread
 * runs on the restricted spawn profile, and every Codex turn on the agent
 * profile, built from that filtered env. Provider CLIs are the daemon's own
 * children; no signal handler is installed and the process is never exited.
 *
 * The host stops when the daemon kills it (its channel disconnects) or when
 * it exits itself (after a reap): it aborts every turn and helper run, waits a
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
  /** The daemon's resolved secure data root, which its Codex sandbox denies parts of. */
  readonly secureDataRoot?: string;
  readonly os: 'darwin' | 'linux' | 'win32';
  /** The filtered agent env the daemon launched this host with. */
  readonly environment: Readonly<Record<string, string>>;
  /**
   * How a turn's worker root id resolves to its directory (CAN-9909 G0-3a).
   * Absent, no turn harness is composed and every turn fails typed.
   */
  readonly resolveCwd?: CodexTurnHarnessOptions['resolveCwd'];
  /** Tests only: the turn harness in place of the Codex one. */
  readonly harness?: DaemonAgentTurnHarness;
  /** The core daemon's Claude turn harness (G0-3b-2); absent, they fail. */
  readonly claudeHarness?: NonNullable<
    DaemonAgentHostServeOptions['claudeHarness']
  >;
  /** Whose login the helpers run on; missing, they are held to `daemon`'s. */
  readonly agentCustody?: CanopyAgentCustodyMode;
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
    createDaemonAgentHostCodexRuntime({
      dataRoot: options.dataRoot,
      ...(options.secureDataRoot !== undefined && {
        secureDataRoot: options.secureDataRoot,
      }),
    });
  const base =
    options.helpers ??
    createDaemonHelperHarness({
      claude: createClaudeHelperHarness(
        {
          environment: options.environment,
          os: options.os,
          track: (child) => {
            children.add(child);
            child.once('exit', () => children.delete(child));
          },
          ...(options.spawn && { spawn: options.spawn }),
        },
        options.agentCustody,
      ),
      codex: createCodexHelperHarness(() =>
        restrictCodexHelperRuntime(codex.acquire()),
      ),
    });
  // Every run also ends with the host, and the teardown waits for it.
  const track = <T extends { readonly signal: AbortSignal }, R>(
    input: T,
    start: (input: T) => Promise<R>,
  ): Promise<R> => {
    if (lifetime.signal.aborted)
      return Promise.reject(new Error('The agent host is stopping.'));
    const run = start({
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
  };
  const helpers: DaemonAgentHelperHarness = {
    run: (input) => track(input, (tracked) => base.run(tracked)),
    ...(base.usageOf && { usageOf: base.usageOf.bind(base) }),
    ...(base.connectorReadUnavailableOf && {
      connectorReadUnavailableOf: base.connectorReadUnavailableOf.bind(base),
    }),
  };
  const { resolveCwd } = options;
  const turns =
    options.harness ??
    (resolveCwd &&
      createCodexTurnHarness({
        runtime: () => codex.acquire(),
        environment: options.environment,
        resolveCwd,
        // The store the host's Codex runtime keeps its leases in.
        threadCapabilitySnapshot: (threadId) =>
          new CodexCapabilityStore(options.dataRoot)
            .readLease(threadId)
            .then((lease) => lease?.snapshotId ?? null),
      }));
  const harness: DaemonAgentTurnHarness | undefined = turns && {
    ...(turns.refusal && { refusal: turns.refusal.bind(turns) }),
    run: (input) => track(input, (tracked) => turns.run(tracked)),
  };
  const claude = options.claudeHarness;
  const claudeHarness: DaemonAgentHostServeOptions['claudeHarness'] =
    claude && {
      ...(claude.prepare && {
        prepare: (params, signal) =>
          claude.prepare?.(
            params,
            AbortSignal.any([signal, lifetime.signal]),
          ) ?? Promise.resolve(null),
      }),
      run: (input) => track(input, (tracked) => claude.run(tracked)),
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
    ...(harness && {
      harness,
      subagents: createDaemonSubagentHarness(harness),
    }),
    ...(claudeHarness && { claudeHarness }),
    signal: lifetime.signal,
  });
}
