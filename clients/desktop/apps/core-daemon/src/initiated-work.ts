import { join } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createDaemonHookQueue,
  type DaemonHookHostActions,
} from '@canopy/core-runtime/node/initiated-work/daemon-hook-queue';
import type {
  OperationService,
  OperationServicePort,
} from '@canopy/core-runtime/node/operations';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { worktreeCheckoutName } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import { desktopSharedWorkspaceConfigNormalizer } from './canopy-json-source';

/**
 * `core.initiatedWork.chatClaim.*` and `core.initiatedWork.queue.*` over the
 * daemon's operation ledger (CAN-9909 H2 Part A): the daemon writes the hook
 * queue files and registers the three child kinds itself. The checkout is
 * read from the workspace manifest only to accept legacy saved paths.
 * `hostActions` lets the daemon's hook runner ask the owner to launch a chat
 * or workflow action (CAN-9913 H1).
 */
export function createDaemonHookQueueModule(options: {
  readonly canonicalDataRoot: string;
  readonly operations: OperationServicePort &
    Pick<OperationService, 'cancelQueuedPipeline'>;
}): { module: RuntimeModule; hostActions: DaemonHookHostActions } {
  const workspaces = join(options.canonicalDataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspaces,
    store: { read: readNodeW5File },
  }).manifest();
  return createDaemonHookQueue({
    dataRoot: options.canonicalDataRoot,
    operations: options.operations,
    checkoutDir: async (workspaceId, worktreeId) => {
      const { config } =
        desktopSharedWorkspaceConfigNormalizer.normalizeWorkspaceConfig(
          await manifests.read(workspaceId),
        );
      return join(
        workspaces,
        workspaceId,
        worktreeCheckoutRootOfManifest(config),
        worktreeCheckoutName(workspaceId, worktreeId),
      );
    },
    onError: (error, context): void => {
      process.stderr.write(
        `${JSON.stringify({ level: 'warn', message: 'hook queue failure', context, error: error instanceof Error ? error.name : 'unknown' })}\n`,
      );
    },
  });
}
