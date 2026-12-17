import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  createInProcessExecutionHostChannelPair,
  type InProcessExecutionHostLauncher,
} from '@canopy/core-platform/execution-host/in-process-channel';
import {
  startInProcessDaemonAgentHost,
  type InProcessDaemonAgentHostOptions,
} from '@canopy/execution-engine/node/agent-host/daemon-host/in-process';
import type { DaemonClaudeTurnHarnessOptions } from './agent-claude-turn-harness';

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

/** Starts one agent host inside the daemon and returns its launcher end. */
export function launchInProcessDaemonAgentHost(options: {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string>>;
  /** How turns resolve their worker root (CAN-9909 G0-3a). */
  readonly resolveCwd?: InProcessDaemonAgentHostOptions['resolveCwd'];
  /** With `resolveCwd`, the host composes the Claude turn harness. */
  readonly claude?: DaemonClaudeTurnInputs;
  readonly composition?: DaemonAgentHostTestComposition;
}): InProcessExecutionHostLauncher {
  const { host, launcher } = createInProcessExecutionHostChannelPair();
  startInProcessDaemonAgentHost({
    channel: host,
    dataRoot: options.dataRoot,
    os: options.os,
    environment: options.environment,
    ...(options.resolveCwd && { resolveCwd: options.resolveCwd }),
    ...(options.resolveCwd &&
      options.claude && {
        claudeHarness: lazyClaudeHarness({
          ...options.claude,
          dataDir: options.dataRoot,
          resolveCwd: options.resolveCwd,
        }),
      }),
    ...options.composition,
  });
  return launcher;
}
