/*
 * Test only (CAN-9910): the writable definitions store Electron main and the
 * CLI used before the daemon held the definitions on every platform. The
 * production `@canopy/execution-engine/pipelines/store` is read-only; the jest
 * setup (apps/desktop-app/src/__tests__/jestPipelineDefinitionsSetup.ts) maps
 * it to this module so the goldens that write definitions in process keep
 * their fixtures. Nothing in production imports it, and the census and the
 * daemon writer boundary check skip __tests__ folders.
 */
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
import {
  syncDirectory,
  writeFileAtomicallySync,
} from '@canopy/execution-engine/node/lib/atomic-file';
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

/**
 * Creates the user pipeline folder; false when it can't be created. Other
 * files kept in that folder create it here, so the folder stays the
 * definitions writer's (CAN-7058). Where the daemon writes the definitions
 * it creates the folder on its first load, so this process leaves it to
 * the daemon (CAN-7524).
 */
export function ensureStoredPipelineDirectory(): boolean {
  return (
    isDaemonPipelineDefinitionOwner(hostOperatingSystem()) ||
    ensureDir(getUserPipelinesDir())
  );
}

/** Confirms published document and index directory entries together. */
export function confirmStoredPipelineDirectoryDurability(): Promise<void> {
  return syncDirectory(getUserPipelinesDir());
}

/**
 * Where the daemon writes the definitions (every platform but Windows,
 * CAN-7524), this process only reads them.
 */
function refuseWhereDaemonOwned(): void {
  if (isDaemonPipelineDefinitionOwner(hostOperatingSystem()))
    throw new Error(
      'Workflow definitions are saved by the background service.',
    );
}

/**
 * The writable definitions store for tests (CAN-5092, CAN-9910): the portable
 * store in core-runtime over this process's data root, bundled resources,
 * owner lock and admitted atomic writer. Same API as before the move.
 */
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
