// Compatibility path: the startup stream repair job lives in core-runtime.
// Electron main binds its host reads and checkpoint writer here and keeps the
// process job, which repairs each scope through its delegation service.
// Discovery's read-only record counts need the delegation store's host ports,
// which the old desktop-shared storage import installed; keep installing them.
import '@canopy/desktop-shared/node/delegation/core-host-ports';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { installStartupStreamRepairHostPorts } from '@canopy/core-runtime/node/agent/delegation-repair/host-ports';
import {
  createStartupStreamRepairJob,
  discoverStartupStreamRepairScopes,
  type StartupStreamRepairJob,
  type StartupStreamRepairScopeResult,
  type StartupStreamRepairSummary,
} from '@canopy/core-runtime/node/agent/delegation-repair/startup-stream-repair';
import { normalizeActivitySectionOrder } from '../../lib/workspace-index-repository';
import { desktopW5FileStore } from '../../lib/w5-commit-log-file-store';
import {
  getAppManagedChatWorkspaceDir,
  getAppWorkspacesRootDir,
  getDataDir,
  getWorkspaceDir,
  getWorkspacesRootDir,
} from '../../lib/paths';
import {
  readWorkspaceWorktreesDetailed,
  readWorkspaceConfigDetailed,
} from '../../lib/workspace-persistence';
import { parseWorkEntriesFile } from '../../lib/cowork-work-entries-file';
import { writeFileAtomically } from '../../lib/atomic-file';
import { startupRepairCheckpointPath } from '../../lib/startup-repair-checkpoint-path';
import { isE2eBuild } from '../../lib/e2e-gate';
import { logMainProcessInfo } from '../../lib/main-process-logging';
import {
  readStartupStreamRepairState,
  startupStreamRepairCheckpointWriter,
} from '@canopy/core-runtime/node/agent/delegation-repair/startup-stream-repair-checkpoint';

export * from '@canopy/core-runtime/node/agent/delegation-repair/startup-stream-repair';

const workspaceIndex = createW5RecordImageReaders({
  root: getWorkspacesRootDir,
  store: desktopW5FileStore,
}).index(normalizeActivitySectionOrder);

// Frozen, so code holding the installed table cannot swap a member later.
installStartupStreamRepairHostPorts(
  Object.freeze({
    readWorkspaceIndex: () => workspaceIndex.read(),
    readWorkspaceConfigDetailed,
    readWorkspaceWorktreesDetailed,
    parseWorkEntriesFile,
    getWorkspaceDir,
    getAppManagedChatWorkspaceDir,
    getAppWorkspacesRootDir,
    checkpointPath: () => startupRepairCheckpointPath(getDataDir()),
    writeFileAtomically,
  }),
);

let processJob: StartupStreamRepairJob | undefined;

function defaultJob(): StartupStreamRepairJob {
  processJob ??= createStartupStreamRepairJob({
    discover: discoverStartupStreamRepairScopes,
    readRepairCheckpoint: readStartupStreamRepairState,
    writeCheckpoint: startupStreamRepairCheckpointWriter('electron_main'),
    repairScope: async (
      scope,
      cutoff,
    ): Promise<StartupStreamRepairScopeResult> => {
      const { repairStartupStreamScope } = await import('./service');
      return repairStartupStreamScope(scope, cutoff);
    },
    now: Date.now,
    logMainProcessInfo,
    isE2eBuild,
    e2eOptedIn: () => process.env.CANOPY_E2E_STARTUP_STREAM_REPAIR === '1',
  });
  return processJob;
}

export function startStartupStreamRepair(): Promise<StartupStreamRepairSummary> {
  return defaultJob().start();
}

export async function shutdownStartupStreamRepair(): Promise<void> {
  await processJob?.shutdown();
}

export function getStartupStreamRepairResult():
  | StartupStreamRepairSummary
  | undefined {
  return processJob?.result();
}
