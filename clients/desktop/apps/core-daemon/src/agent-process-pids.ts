import type { RuntimeModule } from '@canopy/core-runtime';
import {
  CORE_AGENT_PROCESS_PIDS_OPERATIONS,
  createCoreAgentProcessPidsModule,
  createProcessPidFiles,
  type ProcessPidFiles,
  type ProcessPidFilesOptions,
} from '@canopy/core-runtime/node/agent/process-pid-files';
import { CORE_AGENT_PROCESS_PIDS_GRANTS } from '@canopy/protocol/canopy-core';

export { CORE_AGENT_PROCESS_PIDS_OPERATIONS };

export const CORE_AGENT_PROCESS_PIDS_CALLER_GRANTS = [
  CORE_AGENT_PROCESS_PIDS_GRANTS.host,
] as const;

export function createDaemonAgentPidFiles(
  options: Pick<ProcessPidFilesOptions, 'dataRoot' | 'ownership' | 'platform'>,
): ProcessPidFiles {
  return createProcessPidFiles({
    ...options,
    onSetAside: (_registry, keptAs, droppedEntries) =>
      void process.stderr.write(
        droppedEntries === undefined
          ? `An agent process record could not be used and was moved to ${keptAs}. Agent turns are admitted without checking the processes it named.\n`
          : `Damaged entries dropped from an agent process record: ${droppedEntries}. The processes they named are not checked; every other entry still is. The file as it was is kept at ${keptAs}.\n`,
      ),
  });
}

export function createDaemonAgentProcessPids(options: {
  readonly dataRoot: string;
  readonly platform: string | null;
}): { readonly files: ProcessPidFiles; readonly module: RuntimeModule } {
  const files = createDaemonAgentPidFiles(options);
  return { files, module: createCoreAgentProcessPidsModule(files) };
}
