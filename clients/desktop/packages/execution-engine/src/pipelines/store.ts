import {
  createPipelineDefinitionStore,
  ownerFlipRecordFile,
  type PipelineDefinitionStore,
} from '@canopy/core-runtime/node/pipeline/store';
import {
  getBundledPipelinesDir,
  getUserPipelineIndexPath,
  getUserPipelinesDir,
} from '@canopy/execution-engine/pipelines/config-paths';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { withPipelineDefinitionWriterLock } from '@canopy/execution-engine/pipelines/definition-lock';

export type {
  StoredPipelinePath,
  StoredPipelineInfo,
  StoredPipelineWriteRefusal,
  StoredPipelineWriteResult,
  StoredPipelineCommitMarker,
  StoredPipelineCommitMarkerInput,
  StoredPipelinePrepareContext,
  StoredPipelineWriteOptions,
  StoredPipelineIndexStatus,
  StoredPipelineWriterContext,
  StoredPipelineDocumentRead,
  StoredPipelineDocumentState,
} from '@canopy/core-runtime/node/pipeline/store';

export function ensureStoredPipelineDirectory(): boolean {
  return true;
}

const DAEMON_SAVES_DEFINITIONS =
  'Workflow definitions are saved by the background service.';

function refuseDefinitionWrite(): never {
  throw new Error(DAEMON_SAVES_DEFINITIONS);
}

export const pipelineDefinitionStore: PipelineDefinitionStore =
  createPipelineDefinitionStore({
    userPipelinesDir: () => getUserPipelinesDir(),
    userPipelineIndexPath: () => getUserPipelineIndexPath(),
    bundledPipelinesDir: () => getBundledPipelinesDir(),
    withWriterLock: withPipelineDefinitionWriterLock,
    installUserFile: refuseDefinitionWrite,
    removeUserFile: refuseDefinitionWrite,
    flushUserDirectory: refuseDefinitionWrite,
    ensureUserDirectory: ensureStoredPipelineDirectory,
    pruneDamagedIndexCopies: () => undefined,
    defaultWriter: () =>
      typeof process.versions.electron === 'string'
        ? 'electron_main'
        : 'desktop_cli',
    writerModule: 'packages/execution-engine/src/pipelines/store.ts',
    ownerFlipRecordPath: () =>
      ownerFlipRecordFile(getCanopyDataDir(), 'pipeline_definitions'),
  });

export const {
  readStoredPipelineIndexStatus,
  withStoredPipelineWriter,
  withStoredPipelineDefinitionLock,
  withStoredPipelineIndexSnapshot,
  findStoredUserPipelineIdByFilename,
  listStoredPipelines,
  getStoredPipeline,
  getStoredPipelineBySource,
  getStoredPipelineIndexEntry,
  readStoredPipelineDocument,
  inspectStoredPipelineDocument,
  removeUnlistedStoredPipelineDocument,
  readStoredPipelinePresence,
  getStoredPipelineText,
  getStoredPipelinePath,
  getStoredPipelinePathWithSource,
  writeStoredPipeline,
  saveStoredPipeline,
  writeStoredPipelineRemoteMetadata,
  clearStoredPipelineRemoteMetadataByRemoteId,
  setStoredPipelineRemoteLink,
  clearStoredPipelineRemoteLinks,
  readStoredPipelineRevision,
  removeStoredPipeline,
  deleteStoredPipeline,
  updateStoredPipeline,
  duplicateStoredPipeline,
} = pipelineDefinitionStore;
