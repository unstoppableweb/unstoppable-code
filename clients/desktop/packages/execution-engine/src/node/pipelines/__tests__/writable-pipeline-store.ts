import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import * as path from 'node:path';
import {
  createPipelineDefinitionStore,
  ownerFlipRecordFile,
  type PipelineDefinitionStore,
} from '@canopy/core-runtime/node/pipeline/store';
import { flushDirectorySync } from '@canopy/core-platform/directory-flush';
import {
  getBundledPipelinesDir,
  getUserPipelineIndexPath,
  getUserPipelinesDir,
} from '@canopy/execution-engine/pipelines/config-paths';
import { ensureDir } from '@canopy/execution-engine/pipelines/fs-utils';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { withPipelineDefinitionWriterLock } from '@canopy/execution-engine/pipelines/definition-lock';
import { writeFileAtomicallySync } from '@canopy/execution-engine/node/lib/atomic-file';
import { pruneDamagedCopiesSync } from '@canopy/execution-engine/node/lib/damaged-copies';
import { unlinkSync } from 'node:fs';
import { isDaemonPipelineDefinitionOwner } from '@canopy/core-runtime/node/pipeline/daemon';
import { StorageWriteRefusedError } from '@canopy/core-runtime/storage';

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
  return (
    isDaemonPipelineDefinitionOwner(hostOperatingSystem()) ||
    ensureDir(getUserPipelinesDir())
  );
}

function refuseWhereDaemonOwned(): void {
  if (isDaemonPipelineDefinitionOwner(hostOperatingSystem()))
    throw new Error(
      'Workflow definitions are saved by the background service.',
    );
}

export const pipelineDefinitionStore: PipelineDefinitionStore =
  createPipelineDefinitionStore({
    userPipelinesDir: () => getUserPipelinesDir(),
    userPipelineIndexPath: () => getUserPipelineIndexPath(),
    bundledPipelinesDir: () => getBundledPipelinesDir(),
    withWriterLock: withPipelineDefinitionWriterLock,
    installUserFile: (fileName, data, claim) => {
      refuseWhereDaemonOwned();
      try {
        writeFileAtomicallySync(
          path.join(getUserPipelinesDir(), fileName),
          data,
          {
            encoding: 'utf8',
            durable: true,
            admittedWriter: claim,
          },
        );
      } catch (error) {
        if (
          error instanceof StorageWriteRefusedError &&
          error.reason === 'daemon_owned'
        )
          throw new Error(
            'Workflow definitions are saved by the background service.',
          );
        throw error;
      }
    },
    removeUserFile: (fileName) => {
      refuseWhereDaemonOwned();
      unlinkSync(path.join(getUserPipelinesDir(), fileName));
    },
    flushUserDirectory: () => {
      refuseWhereDaemonOwned();
      flushDirectorySync(getUserPipelinesDir());
    },
    ensureUserDirectory: ensureStoredPipelineDirectory,
    pruneDamagedIndexCopies: () => {
      pruneDamagedCopiesSync(getUserPipelineIndexPath());
    },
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
