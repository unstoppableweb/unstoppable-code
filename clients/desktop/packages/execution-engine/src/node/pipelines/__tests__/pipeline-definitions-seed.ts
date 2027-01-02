import { flushDirectorySync } from '@canopy/core-platform/directory-flush';
import {
  createPipelineDefinitionStore,
  type PipelineDefinitionStore,
} from '@canopy/core-runtime/node/pipeline/store';
import { createDaemonPipelineDefinitionStoreEnvironment } from '@canopy/core-runtime/node/pipeline/store/daemon';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage/storage-ownership.generated';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import {
  ensurePrivateLockDirectorySync,
  withOwnerLockFileSync,
} from '@canopy/execution-engine/node/lib/owner-lock-file';
import { getBundledPipelinesDir } from '@canopy/execution-engine/pipelines/config-paths';

export type PipelineDefinitionSeedStore = Pick<
  PipelineDefinitionStore,
  'saveStoredPipeline' | 'writeStoredPipeline'
>;

export function seedAsDefinitionsWriter<T>(
  run: (store: PipelineDefinitionSeedStore) => T,
): T {
  const daemonStore = createPipelineDefinitionStore(
    createDaemonPipelineDefinitionStoreEnvironment({
      platform: 'darwin',
      dataRoot: getCanopyDataDir(),
      bundledPipelinesDir: getBundledPipelinesDir(),
      lock: { ensurePrivateLockDirectorySync, withOwnerLockFileSync },
      flushDirectorySync,
    }),
  );
  return daemonStore.withStoredPipelineWriter(
    { writer: 'daemon', ownership: STORAGE_OWNERSHIP, platform: 'darwin' },
    () => run(daemonStore),
  );
}
