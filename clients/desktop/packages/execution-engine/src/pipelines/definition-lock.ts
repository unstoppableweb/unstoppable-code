import * as path from 'node:path';
import {
  createPipelineDefinitionStore,
  ownerFlipRecordFile,
  type PipelineDefinitionStoreEnvironment,
} from '@canopy/core-runtime/node/pipeline/store';
import {
  getBundledPipelinesDir,
  getUserPipelineIndexPath,
  getUserPipelinesDir,
} from '@canopy/execution-engine/pipelines/config-paths';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import {
  ensurePrivateLockDirectorySync,
  withOwnerLockFileSync,
} from '@canopy/execution-engine/node/lib/owner-lock-file';

export const withPipelineDefinitionWriterLock: PipelineDefinitionStoreEnvironment['withWriterLock'] =
  (operation, options) => {
    const directory = path.join(
      getCanopyDataDir(),
      'locks',
      'pipeline-definitions',
    );
    ensurePrivateLockDirectorySync(directory);
    return withOwnerLockFileSync(
      path.join(directory, 'writer.lock'),
      operation,
      options,
    );
  };

function lockOnly(): never {
  throw new Error('The pipeline definitions lock never writes.');
}

const pipelineDefinitionLock = createPipelineDefinitionStore({
  userPipelinesDir: () => getUserPipelinesDir(),
  userPipelineIndexPath: () => getUserPipelineIndexPath(),
  bundledPipelinesDir: () => getBundledPipelinesDir(),
  withWriterLock: withPipelineDefinitionWriterLock,
  installUserFile: lockOnly,
  removeUserFile: lockOnly,
  flushUserDirectory: lockOnly,
  ensureUserDirectory: lockOnly,
  pruneDamagedIndexCopies: lockOnly,
  defaultWriter: () =>
    typeof process.versions.electron === 'string'
      ? 'electron_main'
      : 'desktop_cli',
  writerModule: 'packages/execution-engine/src/pipelines/definition-lock.ts',
  ownerFlipRecordPath: () =>
    ownerFlipRecordFile(getCanopyDataDir(), 'pipeline_definitions'),
});

export const { withStoredPipelineDefinitionLock } = pipelineDefinitionLock;
