import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  createInProcessExecutionHostChannelPair,
  type InProcessExecutionHostLauncher,
} from '@canopy/core-platform/execution-host/in-process-channel';
import {
  startInProcessDaemonAgentHost,
  type InProcessDaemonAgentHostOptions,
} from '@canopy/execution-engine/node/agent-host/daemon-host/in-process';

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

/** Starts one agent host inside the daemon and returns its launcher end. */
export function launchInProcessDaemonAgentHost(options: {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string>>;
  /** How turns resolve their worker root (CAN-9909 G0-3a). */
  readonly resolveCwd?: InProcessDaemonAgentHostOptions['resolveCwd'];
  readonly composition?: DaemonAgentHostTestComposition;
}): InProcessExecutionHostLauncher {
  const { host, launcher } = createInProcessExecutionHostChannelPair();
  startInProcessDaemonAgentHost({
    channel: host,
    dataRoot: options.dataRoot,
    os: options.os,
    environment: options.environment,
    ...(options.resolveCwd && { resolveCwd: options.resolveCwd }),
    ...options.composition,
  });
  return launcher;
}
