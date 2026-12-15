import {
  createDaemonMemoryExplorerModule,
  type DaemonMemoryExplorerOptions,
  type DaemonMemoryReplicas,
  CORE_MEMORY_EXPLORER_CALLER_GRANTS,
  CORE_MEMORY_EXPLORER_OPERATIONS,
  CORE_MEMORY_EXPLORER_WRITE_OPERATIONS,
} from './memory-explorer-module';
import { raiseBotOwnerRequest } from './bots-monitors-proposals';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import { WORKER_PIPELINE_OWNER_SERVED_REVISIONS } from '@canopy/protocol/canopy-core';
import { workspaceListedBy } from './memory-maintenance-reads';
import type { CoreWorkspaceReadsLoader } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import type { RuntimeModule } from '@canopy/core-runtime';

export {
  CORE_MEMORY_EXPLORER_CALLER_GRANTS,
  CORE_MEMORY_EXPLORER_OPERATIONS,
  CORE_MEMORY_EXPLORER_WRITE_OPERATIONS,
};

type BotOwner = Pick<
  PipelineOwnerChannel,
  'broker' | 'ownerSubscribed' | 'onOwnerEpochEnd'
>;

/**
 * Asks the desktop owner whether a Bot request's Labs generation is still
 * live (CAN-9910 M-Bot), for Explorer CRUD and Bot snapshot restore.
 */
export function ownerBotGateGenerationCheck(
  owner: BotOwner,
): (generation: string) => Promise<boolean> {
  return async (generation) => {
    const action = 'owner.bots.memory.checkAdmission';
    if (
      !owner.broker.servesOwner(
        action,
        WORKER_PIPELINE_OWNER_SERVED_REVISIONS[action],
      )
    )
      return false;
    // A replacement can inherit a pending request even if the owner
    // never looks disconnected. Only its original stream may confirm it.
    let current = true;
    const unsubscribe = owner.onOwnerEpochEnd(() => {
      current = false;
    });
    try {
      const answer = await raiseBotOwnerRequest(
        owner,
        { action, generation },
        5_000,
      );
      return (
        current &&
        answer.kind === 'bots.memory.checkAdmission' &&
        answer.admitted
      );
    } finally {
      unsubscribe();
    }
  };
}

/** `core.memory.document.*` and `core.memory.item.*` Explorer CRUD (CAN-9910 M1a). */
export function createDaemonMemoryExplorerModuleForDaemon(
  dataRoot: string,
  loader?: CoreWorkspaceReadsLoader,
  dataRootResolver: () => string = (): string => dataRoot,
  owner?: BotOwner,
  canWriteDeviceLocal?: DaemonMemoryExplorerOptions['canWriteDeviceLocal'],
  replicas?: DaemonMemoryReplicas,
): RuntimeModule {
  return createDaemonMemoryExplorerModule({
    dataRoot,
    dataRootResolver,
    canWriteDeviceLocal,
    ...(replicas && { replicas }),
    ...(owner && {
      checkBotGateGeneration: ownerBotGateGenerationCheck(owner),
    }),
    ...(loader !== undefined
      ? { workspaceKnown: workspaceListedBy(loader) }
      : {}),
  });
}
