import type { CodexAppServerProcessOps } from '@canopy/execution-engine/node/agent-host/process/codex-app-server-process-registry';
import type { ObservedProcessIdentity } from '@canopy/execution-engine/node/agent-host/process/claude-process-registry';

export const APP_SERVER_REAP_START_TOLERANCE_MS = 5_000;

export interface AppServerReapIdentityOptions {
  readonly recordedAtMs: number | null;
  readonly readProcessIdentity: (
    pid: number,
  ) => Promise<ObservedProcessIdentity | null>;
  readonly killProcessTree: (pid: number) => Promise<void>;
}

function runsAppServer(commandLine: string): boolean {
  const words = commandLine.toLowerCase();
  return words.includes('codex') && words.includes('app-server');
}

export function appServerReapIdentityOps(
  options: AppServerReapIdentityOptions,
): CodexAppServerProcessOps {
  return {
    async isCodexAppServerProcess(pid): Promise<boolean> {
      if (options.recordedAtMs === null) return false;
      let observed: ObservedProcessIdentity | null;
      try {
        observed = await options.readProcessIdentity(pid);
      } catch {
        return false;
      }
      if (!observed) return false;
      if (
        observed.startedAtMs >
        options.recordedAtMs + APP_SERVER_REAP_START_TOLERANCE_MS
      )
        return false;
      return runsAppServer(observed.commandLine);
    },
    killProcessTree: options.killProcessTree,
  };
}
