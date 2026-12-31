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
import { syncDirectory } from '../node/lib/atomic-file';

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

/**
 * The daemon writes the pipeline definitions on every platform (CAN-7524,
 * CAN-9910): it creates the user pipeline folder on its first load, and this
 * process never creates it.
 */
export function ensureStoredPipelineDirectory(): boolean {
  return true;
}

/** Confirms published document and index directory entries together. */
export function confirmStoredPipelineDirectoryDurability(): Promise<void> {
  return syncDirectory(getUserPipelinesDir());
}

const DAEMON_SAVES_DEFINITIONS =
  'Workflow definitions are saved by the background service.';

/** Every definitions write is the daemon's; this process only reads them. */
function refuseDefinitionWrite(): never {
  throw new Error(DAEMON_SAVES_DEFINITIONS);
}

/**
 * Electron main's and the CLI's definitions store (CAN-5092): the portable
 * store in core-runtime over this process's data root and bundled
 * resources, read-only (CAN-9910). The daemon holds the definitions on
 * macOS, Linux and Windows, so every definitions file write here is
 * refused, and this module imports no file writer: Electron main and
 * the CLI reach the definitions' writer only through the daemon
 * (check:daemon-writer-boundary). The damaged index copies are the daemon's
 * to prune. Same API as before the move.
 */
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
  restoreStoredPipelineDocumentBytesIfRevision,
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
  reconcileStoredPipelineIndex,
  duplicateStoredPipeline,
} = pipelineDefinitionStore;
