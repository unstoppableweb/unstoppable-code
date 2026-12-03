/**
 * Install intent records (CAN-5633): Electron main's install journal. The
 * journal is core-runtime's `store/install-journal.ts` (CAN-7058); this
 * module builds it over main's paths, durable writes, stores and logging,
 * and keeps the exports main's callers use.
 *
 * Each port looks its function up when called, as the journal's calls did
 * before it moved.
 */
import { mkdir, rename, rm, rmdir } from 'node:fs/promises';
import {
  isInstallReceipt,
  type InstallReceipt,
} from '@canopy/execution-engine/lib/resource-context-policy';
import { pruneDamagedCopies } from '@canopy/execution-engine/node/lib/damaged-copies';
import {
  confirmStoredPipelineDirectoryDurability,
  removeUnlistedStoredPipelineDocument,
  removeStoredPipeline,
  writeStoredPipeline,
} from '@canopy/execution-engine/pipelines/store';
import { inspectStoredPipelineDocument } from '@canopy/execution-engine/pipelines/store-read';
import { isDaemonPipelineDefinitionOwner } from '@canopy/core-runtime/node/pipeline/daemon';
import type {
  CapabilityPackageInstallRecordV1,
  PipelinePackageInstallRecordV1,
} from '@canopy/execution-engine/types/pipeline';
import {
  assertRowWritable,
  createPipelineInstallJournal,
  type PipelineInstallIntentSource,
  type PipelineInstallJournalEnvironment,
  type PipelineInstallJournalIntent,
} from '@canopy/core-runtime/node/pipeline/store';
import {
  readCommittedInstallSubscriptionVersion,
  recordCommittedSharedItemInstall,
  recordSharedItemLocalUninstall,
} from '../canopy-cloud/shared-item-subscriptions';
import {
  createDirectoryDurably,
  syncDirectory,
  writeFileAtomically,
} from '../lib/atomic-file';
import { writeStoreFileDurably } from '../lib/durable-store-write';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  getDataDir,
  getPipelineAssetsDir,
  getPipelineAssetsManifestPath,
  getPipelineInstallIntentsDir,
  getPipelinePackageInstallStorePath,
} from '../lib/paths';
import { createResourceInstallReceiptsStore } from '../lib/resource-install-receipts';
import {
  deleteUserPipelineLocalMetadata,
  setUserPipelineAgentAuthorIfCurrent,
} from './pipeline-local-metadata-store';
import {
  definitionRemoval,
  noteDefinitionRemoved,
} from './removed-definitions';
import {
  findCapabilityPackageInstallByOwner,
  removeCapabilityPackageInstall,
  upsertCapabilityPackageInstall,
} from './pipeline-package-install-store';
import * as localPipelineService from './pipeline-service';

export {
  PIPELINE_DEFINITION_REMOVED_MESSAGE,
  PIPELINE_DEFINITION_RESTORING_MESSAGE,
  PIPELINE_DEFINITION_UNCONFIRMED_MESSAGE,
  RUN_START_RECOVERY_WAIT_MS,
  PipelineInstallCleanupPendingError,
  type PipelineDefinitionRecovery,
  type PipelineDefinitionRecoveryRefusal,
  type PipelineInstallIntentSource,
} from '@canopy/core-runtime/node/pipeline/store';

/** A run start's wait for its definition's rollback (CAN-7308) is main's job. */
function startRecoveryWait(run: () => void, waitMs: number): NodeJS.Timeout {
  const timer = setTimeout(run, waitMs);
  return timer;
}

export type PipelineInstallIntent = PipelineInstallJournalIntent<
  InstallReceipt,
  PipelinePackageInstallRecordV1
>;

/** The journal's environment over Electron main's paths, stores and writes. */
export const pipelineInstallJournalEnvironment: PipelineInstallJournalEnvironment<
  InstallReceipt,
  CapabilityPackageInstallRecordV1
> = {
  getPipelineInstallIntentsDir: () => getPipelineInstallIntentsDir(),
  getDataDir: () => getDataDir(),
  getPipelineAssetsDir: (definitionId) => getPipelineAssetsDir(definitionId),
  getPipelineAssetsManifestPath: (definitionId) =>
    getPipelineAssetsManifestPath(definitionId),
  // Electron main is the single writer under its single-instance lock,
  // until the intents row's owner record names another owner (CAN-7690).
  assertWritable: () =>
    assertRowWritable(
      getDataDir(),
      'pipeline_install_intents',
      'electron_main',
    ),
  createDirectoryDurably: (directoryPath, options) =>
    createDirectoryDurably(directoryPath, options),
  syncDirectory: (directoryPath) => syncDirectory(directoryPath),
  writeFileAtomically: (targetPath, data, options) =>
    writeFileAtomically(targetPath, data, options),
  writeStoreFileDurably: (targetPath, data, options) =>
    writeStoreFileDurably(targetPath, data, options),
  definitions: {
    inspectStoredPipelineDocument: (id) => inspectStoredPipelineDocument(id),
    removeUnlistedStoredPipelineDocument: (id, expectedSha256) =>
      isDaemonPipelineDefinitionOwner()
        ? {
            ok: false,
            reason: 'owner_moved',
            message: 'The core service keeps the workflows now.',
          }
        : removeUnlistedStoredPipelineDocument(id, expectedSha256),
    removeStoredPipeline: (id, options) => removeStoredPipeline(id, options),
    writeStoredPipeline: (input, options) =>
      writeStoredPipeline(input, options),
  },
  pipelineService: {
    getPipeline: (id) => localPipelineService.getPipeline(id),
    getPipelineText: (id) => localPipelineService.getPipelineText(id),
  },
  deleteUserPipelineLocalMetadata: (definitionId) => {
    deleteUserPipelineLocalMetadata(definitionId);
  },
  clearInstalledPipelineMarker: ({ definitionId, revision, event }) => {
    const result = setUserPipelineAgentAuthorIfCurrent(definitionId, null, {
      revision,
      requireDurable: true,
      committedInstallEvent: event,
    });
    if (result === 'newer_revision') return;
    if (result !== 'written' && result !== 'unchanged')
      throw new Error(
        `Could not clear the installed workflow’s agent marker: ${result}`,
      );
  },
  recordCommittedSubscription: (
    { observedLedgerVersion, ...subscription },
    recovery,
  ) =>
    recordCommittedSharedItemInstall(
      { kind: 'pipeline', ...subscription },
      recovery,
      observedLedgerVersion,
    ),
  installRecords: {
    storePath: () => getPipelinePackageInstallStorePath(),
    find: (storePath, owner) =>
      findCapabilityPackageInstallByOwner(storePath, owner),
    upsert: (storePath, record) =>
      upsertCapabilityPackageInstall(storePath, record),
    remove: (storePath, owner) =>
      removeCapabilityPackageInstall(storePath, owner),
  },
  installReceipts: (accountId) => createResourceInstallReceiptsStore(accountId),
  isInstallReceipt: (value) => isInstallReceipt(value),
  recordSharedItemLocalUninstall: (item) => {
    recordSharedItemLocalUninstall(item);
  },
  noteDefinitionRemoved: (definitionId, removal) => {
    noteDefinitionRemoved(definitionId, removal);
  },
  definitionRemoval: (definitionId) => definitionRemoval(definitionId),
  warn: (message, context) => {
    logMainProcessWarn(message, context);
  },
  setTimeout: startRecoveryWait,
  clearTimeout: (timer) => {
    clearTimeout(timer);
  },
  removePath: (target, options) => rm(target, options),
  removeEmptyFolder: (folder) => rmdir(folder),
  renamePath: (source, destination) => rename(source, destination),
  makeFolder: (folder, options) => mkdir(folder, options),
  pruneDamagedCopies: (names) => pruneDamagedCopies(names),
};

const journal = createPipelineInstallJournal<
  InstallReceipt,
  CapabilityPackageInstallRecordV1,
  PipelinePackageInstallRecordV1
>(pipelineInstallJournalEnvironment);

export const recoverInterruptedPipelineInstalls =
  journal.recoverInterruptedPipelineInstalls;
export const isPipelineDefinitionClaimed = journal.isPipelineDefinitionClaimed;
export const whenPipelineInstallsRecovered =
  journal.whenPipelineInstallsRecovered;
export const whenPipelineDefinitionRecovered =
  journal.whenPipelineDefinitionRecovered;
export const pipelineDefinitionRecoveryRefusal =
  journal.pipelineDefinitionRecoveryRefusal;
export async function beginPipelineInstallIntent(
  source: PipelineInstallIntentSource,
): Promise<PipelineInstallIntent> {
  const intent = await journal.beginPipelineInstallIntent(source);
  return {
    ...intent,
    async finish(markerClears, subscription): Promise<void> {
      // The definition and index can both be visible after an unconfirmed
      // directory flush. Keep the install reversible until they are confirmed.
      if (markerClears?.length && !isDaemonPipelineDefinitionOwner())
        await confirmStoredPipelineDirectoryDurability();
      await intent.finish(
        markerClears,
        subscription && {
          ...subscription,
          observedLedgerVersion: await readCommittedInstallSubscriptionVersion({
            kind: 'pipeline',
            ...subscription,
          }),
        },
      );
    },
  };
}
