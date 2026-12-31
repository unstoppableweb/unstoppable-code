import type { CodexAppServerProcessOps } from '@canopy/execution-engine/node/agent-host/process/codex-app-server-process-registry';
import type { ObservedProcessIdentity } from '@canopy/execution-engine/node/agent-host/process/claude-process-registry';

/**
 * How late a live process may have started after its PID file's last write
 * and still be the child that file recorded: the file is rewritten after
 * each spawn, so a recorded child started before it, give or take `ps`'s
 * whole-second precision.
 */
export const APP_SERVER_REAP_START_TOLERANCE_MS = 5_000;

export interface AppServerReapIdentityOptions {
  /** When the PID file was last written; null when it has no record time. */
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

/**
 * The app-server reaper's process checks for the daemon agent host. Its PID
 * file records no start time, so a PID counts as a recorded child only when
 * it runs an app-server AND started no later than the file's last write.
 * A process that started after it reuses the PID and is never signalled.
 */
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
