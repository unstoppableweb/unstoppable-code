import type { RuntimeModule } from '@canopy/core-runtime';
import {
  CORE_AGENT_PROCESS_PIDS_OPERATIONS,
  createCoreAgentProcessPidsModule,
  createProcessPidFiles,
  type ProcessPidFiles,
} from '@canopy/core-runtime/node/agent/process-pid-files';
import { CORE_AGENT_PROCESS_PIDS_GRANTS } from '@canopy/protocol/canopy-core';

export { CORE_AGENT_PROCESS_PIDS_OPERATIONS };

/** Only the launching desktop's proven peer gets it (`connectionCaller`). */
export const CORE_AGENT_PROCESS_PIDS_CALLER_GRANTS = [
  CORE_AGENT_PROCESS_PIDS_GRANTS.host,
] as const;

/**
 * The daemon's PID registries (CAN-9909): the single writer of
 * `claude_process_pids` and `codex_app_server_pids` on macOS, Linux and
 * Windows. The module serves Electron main's slice; the agent worker reaps
 * and clears its own slice through the same writer, so the two never race.
 */
export function createDaemonAgentProcessPids(options: {
  readonly dataRoot: string;
  readonly platform: string | null;
}): { readonly files: ProcessPidFiles; readonly module: RuntimeModule } {
  const files = createProcessPidFiles(options);
  return { files, module: createCoreAgentProcessPidsModule(files) };
}
