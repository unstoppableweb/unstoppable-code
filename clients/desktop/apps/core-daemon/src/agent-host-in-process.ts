import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { ConnectedExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import {
  createInProcessExecutionHostChannelPair,
  type InProcessExecutionHostLauncher,
} from '@canopy/core-platform/execution-host/in-process-channel';
import {
  startInProcessDaemonAgentHost,
  type InProcessDaemonAgentHostOptions,
} from '@canopy/execution-engine/node/agent-host/daemon-host/in-process';
import type {
  CanopyAgentCustodyMode,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { DaemonClaudeTurnHarnessOptions } from './agent-claude-turn-harness';
import type { DaemonClaudePluginSessions } from './agent-claude-plugin-sessions';

/*
 * The daemon's in-process agent host (CAN-9909 8a-H): the worker-plane
 * module where the core daemon reaches the agent host's provider runtimes.
 * The core graph (execution-hosts.ts, the agent worker) reaches the host only
 * through this module, as an in-process channel, and never imports a
 * provider runtime itself.
 */

/**
 * Trusted test composition only: what in-process agent hosts serve with in
 * place of the provider runtimes. A compiled daemon refuses it.
 */
export type DaemonAgentHostTestComposition = Pick<
  InProcessDaemonAgentHostOptions,
  'helpers' | 'harness' | 'serve' | 'codex' | 'spawn' | 'teardownGraceMs'
>;

type ClaudeHarness = NonNullable<
  InProcessDaemonAgentHostOptions['claudeHarness']
>;

/** What a Claude turn needs beyond the host's own options (G0-3b-2). */
export type DaemonClaudeTurnInputs = Omit<
  DaemonClaudeTurnHarnessOptions,
  'dataDir' | 'resolveCwd'
>;

/**
 * The Claude turn harness, loaded on the first Claude turn (G0-3b-2): its
 * graph has load-time effects. A failed load fails every Claude turn.
 */
function lazyClaudeHarness(
  options: DaemonClaudeTurnHarnessOptions,
): ClaudeHarness {
  let harness: Promise<ClaudeHarness> | undefined;
  const load = (): Promise<ClaudeHarness> =>
    (harness ??= import('./agent-claude-turn-harness').then((module) =>
      module.createDaemonClaudeTurnHarness(options),
    ));
  return {
    // Loaded before ready, so its refusal (a stopped harness) spends nothing.
    prepare: async (params, signal) =>
      (await load()).prepare?.(params, signal) ?? null,
    run: async (input) => (await load()).run(input),
  };
}

/**
 * Which chats run on a long-lived, plugin-capable Claude session (CAN-9909
 * L3) instead of the plugin-free turn harness. Absent, every Claude turn is
 * plugin-free, as before.
 */
export interface DaemonClaudePluginInputs {
  /**
   * The directories a chat's plugins must resolve inside. Only the daemon
   * may write under them (never the user, a turn or another process): a
   * plugin is checked when its session is prepared and read by the CLI
   * afterwards, so a writer between the two could load what the check
   * refused (S-m3, a recorded follow-up).
   */
  readonly roots: readonly string[];
  /**
   * The chat's plugins as untrusted `{ id, path }` entries; null or empty
   * for a plugin-free turn. A list the daemon does not admit refuses the
   * turn: it never runs without the plugins it asked for.
   */
  resolve(
    scope: WorkerAgentTurnScope,
    signal: AbortSignal,
  ): Promise<readonly unknown[] | null>;
}

/**
 * The Claude harness with plugin-capable sessions in front (CAN-9909 L3):
 * a turn whose chat has plugins runs on that chat's long-lived session;
 * any other turn runs on the plugin-free harness unchanged, once the chat's
 * plugin session (if any) has ended. Both load on first use. `lifetime`
 * ends every session when the host stops; `close()` resolves once their
 * teardown has finished.
 */
export function lazyClaudeHarnessWithPlugins(
  options: DaemonClaudeTurnHarnessOptions,
  plugins: DaemonClaudePluginInputs,
  lifetime: AbortSignal,
): ClaudeHarness & { close(): Promise<void> } {
  const harness = lazyClaudeHarness(options);
  let sessions: Promise<DaemonClaudePluginSessions> | undefined;
  const load = (): Promise<DaemonClaudePluginSessions> =>
    (sessions ??= import('./agent-claude-plugin-sessions').then((module) =>
      module.createDaemonClaudePluginSessions({
        ...options,
        pluginRoots: plugins.roots,
        signal: lifetime,
      }),
    ));
  // The turns prepared on a plugin session, by run id, with the listener
  // that forgets one whose turn ends before it runs. The host joins every
  // prepare signal to its own life, so no entry outlives the host.
  const routed = new Map<string, () => void>();
  return {
    // A rejected resolve fails the turn (the server finishes it 'failed'):
    // a chat whose plugins cannot be read never runs without them.
    prepare: async (params, signal) => {
      const list = await plugins.resolve(params.scope, signal);
      if (list && list.length > 0) {
        const refusal = await (await load()).prepare(params, list, signal);
        if (refusal === null) {
          const { turnRunId } = params;
          const forget = (): void => void routed.delete(turnRunId);
          signal.addEventListener('abort', forget, { once: true });
          routed.set(turnRunId, () =>
            signal.removeEventListener('abort', forget),
          );
        }
        return refusal;
      }
      // The chat's plugins were removed: its idle session ends first. One
      // with a turn prepared or running keeps it, and this turn is busy.
      if (sessions) {
        const loaded = await sessions;
        if (loaded.holds(params)) {
          const busy = await loaded.release(params);
          if (busy !== null) return busy;
        }
      }
      return harness.prepare ? harness.prepare(params, signal) : null;
    },
    run: async (input) => {
      const unlisten = routed.get(input.params.turnRunId);
      if (!unlisten) return harness.run(input);
      routed.delete(input.params.turnRunId);
      unlisten();
      return (await load()).run(input);
    },
    close: async () => {
      if (sessions) await (await sessions).close();
    },
  };
}

/** Starts one agent host inside the daemon and returns its launcher end. */
export function launchInProcessDaemonAgentHost(options: {
  readonly dataRoot: string;
  readonly secureDataRoot?: string;
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string>>;
  /** How turns resolve their worker root (CAN-9909 G0-3a). */
  readonly resolveCwd?: InProcessDaemonAgentHostOptions['resolveCwd'];
  /** Whose login the helpers run on; missing, they are held to `daemon`'s. */
  readonly agentCustody?: CanopyAgentCustodyMode;
  /** With `resolveCwd`, the host composes the Claude turn harness. */
  readonly claude?: DaemonClaudeTurnInputs;
  /** With `claude`, chats with plugins run on long-lived sessions. */
  readonly claudePlugins?: DaemonClaudePluginInputs;
  readonly composition?: DaemonAgentHostTestComposition;
}): InProcessExecutionHostLauncher {
  const { host, launcher } = createInProcessExecutionHostChannelPair();
  const claudeOptions: DaemonClaudeTurnHarnessOptions | undefined =
    options.resolveCwd && options.claude
      ? {
          ...options.claude,
          dataDir: options.dataRoot,
          resolveCwd: options.resolveCwd,
        }
      : undefined;
  let channel: ConnectedExecutionHostChannel = host;
  let claudeHarness: ClaudeHarness | undefined =
    claudeOptions && lazyClaudeHarness(claudeOptions);
  if (claudeOptions && options.claudePlugins) {
    // The plugin sessions outlive turns: the host's exit waits for their
    // teardown to finish (each within the teardown deadline, so it never
    // hangs), and losing the daemon ends them too.
    const lifetime = new AbortController();
    const withPlugins = lazyClaudeHarnessWithPlugins(
      claudeOptions,
      options.claudePlugins,
      lifetime.signal,
    );
    claudeHarness = withPlugins;
    host.onDisconnect(() => lifetime.abort());
    channel = {
      postMessage: (message): void => host.postMessage(message),
      on: (event, listener): unknown => host.on(event, listener),
      once: (event, listener): unknown => host.once(event, listener),
      exit: (code): void => {
        lifetime.abort();
        void withPlugins
          .close()
          .catch(() => undefined)
          .then(() => host.exit(code));
      },
      congested: (): boolean => host.congested(),
      onceDrained: (listener): void => host.onceDrained(listener),
      onDisconnect: (handler): void => host.onDisconnect(handler),
    };
  }
  startInProcessDaemonAgentHost({
    channel,
    dataRoot: options.dataRoot,
    ...(options.secureDataRoot !== undefined && {
      secureDataRoot: options.secureDataRoot,
    }),
    os: options.os,
    environment: options.environment,
    ...(options.resolveCwd && { resolveCwd: options.resolveCwd }),
    ...(claudeHarness && { claudeHarness }),
    ...(options.agentCustody && { agentCustody: options.agentCustody }),
    ...options.composition,
  });
  return launcher;
}
