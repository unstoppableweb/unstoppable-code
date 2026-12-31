// CAN-8170: seeds definitions for a suite that only needs them on disk, so
// it keeps testing the build it runs on across the CAN-7524 flip.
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

/** The store a seed writes through. */
export type PipelineDefinitionSeedStore = Pick<
  PipelineDefinitionStore,
  'saveStoredPipeline' | 'writeStoredPipeline'
>;

/**
 * Runs a test's seed writes through `store`: the daemon's own store over
 * this data root and lock, the only writer of the definitions since
 * CAN-7524, as the daemon. Its writes claim the compiled rows, read from
 * the generated module so a suite that mocks the storage rows to test a
 * pre-flip decision still seeds through what production admits. `run` must finish its writes synchronously, as
 * `withStoredPipelineWriter` requires.
 */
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
