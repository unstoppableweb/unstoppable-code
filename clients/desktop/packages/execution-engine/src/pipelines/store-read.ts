import {
  createPipelineDefinitionStore,
  type PipelineDefinitionStore,
} from '@canopy/core-runtime/node/pipeline/store';
import {
  getBundledPipelinesDir,
  getUserPipelineIndexPath,
  getUserPipelinesDir,
} from '@canopy/execution-engine/pipelines/config-paths';

export type {
  StoredPipelinePath,
  StoredPipelineInfo,
  StoredPipelineIndexStatus,
  StoredPipelineDocumentRead,
  StoredPipelineDocumentState,
} from '@canopy/core-runtime/node/pipeline/store';

function readOnly(): never {
  throw new Error('The pipeline definitions reader never writes.');
}

const pipelineDefinitionReader: PipelineDefinitionStore =
  createPipelineDefinitionStore({
    userPipelinesDir: () => getUserPipelinesDir(),
    userPipelineIndexPath: () => getUserPipelineIndexPath(),
    bundledPipelinesDir: () => getBundledPipelinesDir(),
    withWriterLock: readOnly,
    installUserFile: readOnly,
    removeUserFile: readOnly,
    flushUserDirectory: readOnly,
    ensureUserDirectory: readOnly,
    pruneDamagedIndexCopies: readOnly,
    defaultWriter: readOnly,
    writerModule: 'packages/execution-engine/src/pipelines/store-read.ts',
  });

export const {
  readStoredPipelineIndexStatus,
  withStoredPipelineIndexSnapshot,
  findStoredUserPipelineIdByFilename,
  listStoredPipelines,
  getStoredPipeline,
  getStoredPipelineBySource,
  getStoredPipelineIndexEntry,
  readStoredPipelineDocument,
  inspectStoredPipelineDocument,
  readStoredPipelinePresence,
  getStoredPipelineText,
  getStoredPipelinePath,
  getStoredPipelinePathWithSource,
  readStoredPipelineRevision,
} = pipelineDefinitionReader;
