import { mkdir, rename, rm, rmdir } from 'node:fs/promises';
import {
  isInstallReceipt,
  type InstallReceipt,
} from '@canopy/execution-engine/lib/resource-context-policy';
import { CANOPY_CLOUD_SERVER_ID } from '@canopy/desktop-shared/constants/canopy-cloud';
import { buildSharedPipelineId } from '@canopy/desktop-shared/pipelines/shared-pipeline-id';
import { pruneDamagedCopies } from '@canopy/execution-engine/node/lib/damaged-copies';
import { inspectStoredPipelineDocument } from '@canopy/execution-engine/pipelines/store-read';
import type {
  CapabilityPackageInstallRecordV1,
  PipelinePackageInstallRecordV1,
} from '@canopy/execution-engine/types/pipeline';
import type { CorePipelineDefinitionReplayControls } from '@canopy/core-runtime/node/pipeline';
import {
  assertRowWritable,
  createPipelineInstallJournal,
  type PipelineInstallIntentSource,
  type PipelineInstallJournalEnvironment,
  type PipelineInstallJournalIntent,
  type StoredPipelineWriteResult,
  type UnresolvedCommittedImportReceipt,
} from '@canopy/core-runtime/node/pipeline/store';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { peekDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import {
  getWorkflowChatRegistry,
  type DraftWorkflowState,
  type WorkflowChatRegistry,
} from '../pipeline-editor/workflow-chat-registry';
import {
  getWorkflowSealedStorage,
  isWorkflowSealedEnvelope,
  WorkflowSealedStorageError,
  type WorkflowSealedStorage,
} from '../pipeline-editor/workflow-sealed-storage';
import { isRecord } from '../lib/type-guards';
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
import type * as Dispatch from '../canopy-runtime/pipeline-definition-dispatch';
import {
  getDataDir,
  getPipelineAssetsDir,
  getPipelineAssetsManifestPath,
  getPipelineInstallIntentsDir,
} from '../lib/paths';
import { createResourceInstallReceiptsStore } from '../lib/resource-install-receipts';
import {
  confirmCommittedUserPipelineOwnerDurable,
  deleteUserPipelineLocalMetadata,
  setUserPipelineAgentAuthorIfCurrent,
} from './pipeline-local-metadata-store';
import {
  definitionRemoval,
  noteDefinitionRemoved,
} from './removed-definitions';
import { findCapabilityPackageInstallByOwner } from './pipeline-package-install-store';
import { restorePackageInstallInDaemon } from '../lib/daemon-pipeline-package-route';
import * as localPipelineService from './pipeline-service';

const dispatch = (): Promise<typeof Dispatch> =>
  import('../canopy-runtime/pipeline-definition-dispatch');

export {
  PIPELINE_DEFINITION_REMOVED_MESSAGE,
  PIPELINE_DEFINITION_RESTORING_MESSAGE,
  PIPELINE_DEFINITION_UNCONFIRMED_MESSAGE,
  RUN_START_RECOVERY_WAIT_MS,
  PipelineInstallCleanupPendingError,
  type PipelineDefinitionRecovery,
  type PipelineDefinitionRecoveryRefusal,
  type PipelineInstallIntentSource,
  type UnresolvedCommittedImportReceipt,
} from '@canopy/core-runtime/node/pipeline/store';

function startRecoveryWait(run: () => void, waitMs: number): NodeJS.Timeout {
  const timer = setTimeout(run, waitMs);
  return timer;
}

export type PipelineInstallIntent = PipelineInstallJournalIntent<
  InstallReceipt,
  PipelinePackageInstallRecordV1
>;

const HEX_64 = /^[0-9a-f]{64}$/;
const COMMIT_RECEIPT_AAD_PURPOSE = 'pipeline-install-commit-receipt';

export interface CommittedImportReceiptPayload {
  readonly version: 1;
  readonly draftKey?: string;
  readonly callerKey: string;
  readonly createIdempotencyKey: string;
  readonly requestFingerprint: string;
  readonly definitionId: string;
  readonly revision: number;
  readonly checksum: string;
  readonly enabled: boolean;
  readonly owner: string;
  readonly remoteDefinitionId: string;
  readonly remoteVersion: string | null;
}

function parseCommittedImportReceiptPayload(
  value: unknown,
): CommittedImportReceiptPayload | null {
  if (!isRecord(value) || value.version !== 1) return null;
  if (
    (value.draftKey !== undefined &&
      (typeof value.draftKey !== 'string' ||
        value.draftKey.trim() === '' ||
        value.draftKey.length > 256)) ||
    typeof value.callerKey !== 'string' ||
    !HEX_64.test(value.callerKey) ||
    typeof value.createIdempotencyKey !== 'string' ||
    value.createIdempotencyKey.trim() === '' ||
    value.createIdempotencyKey.length > 256 ||
    typeof value.requestFingerprint !== 'string' ||
    !HEX_64.test(value.requestFingerprint) ||
    typeof value.definitionId !== 'string' ||
    value.definitionId.trim() === '' ||
    value.definitionId.length > 512 ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision <= 0 ||
    typeof value.checksum !== 'string' ||
    value.checksum.trim() === '' ||
    value.checksum.length > 512 ||
    typeof value.enabled !== 'boolean' ||
    typeof value.owner !== 'string' ||
    typeof value.remoteDefinitionId !== 'string' ||
    value.remoteDefinitionId.trim() === '' ||
    (value.remoteVersion !== null && typeof value.remoteVersion !== 'string')
  ) {
    return null;
  }
  const ownerCtx = parseWorkspaceContext(value.owner);
  if (ownerCtx === null) return null;
  return {
    version: 1,
    ...(value.draftKey === undefined ? {} : { draftKey: value.draftKey }),
    callerKey: value.callerKey,
    createIdempotencyKey: value.createIdempotencyKey,
    requestFingerprint: value.requestFingerprint,
    definitionId: value.definitionId,
    revision: value.revision,
    checksum: value.checksum,
    enabled: value.enabled,
    owner: serializeWorkspaceContext(ownerCtx),
    remoteDefinitionId: value.remoteDefinitionId,
    remoteVersion: value.remoteVersion,
  };
}

export async function sealCommittedImportReceipt(
  intentId: string,
  payload: CommittedImportReceiptPayload,
): Promise<string> {
  const validated = parseCommittedImportReceiptPayload(payload);
  if (!validated) throw new Error('Invalid committed import receipt payload.');
  const envelope = await getWorkflowSealedStorage().seal(
    'metadata',
    { purpose: COMMIT_RECEIPT_AAD_PURPOSE, intentId },
    JSON.stringify(validated),
  );
  return envelope.toString('base64');
}

class CommittedImportReceiptUnopenableError extends Error {
  declare readonly cause?: unknown;
  public readonly reason = 'receipt_unopenable';

  public constructor(intentId: string, cause: unknown) {
    super(`The receipt of the committed import ${intentId} cannot be opened.`);
    this.cause = cause;
    this.name = 'CommittedImportReceiptUnopenableError';
  }
}

const RECEIPT_PAYLOAD_VERSION = 1;

function isFromNewerVersion(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.version === 'number' &&
    value.version > RECEIPT_PAYLOAD_VERSION
  );
}

function isPermanentOpenFailure(error: unknown): boolean {
  return (
    error instanceof WorkflowSealedStorageError &&
    (error.code === 'authentication_failed' ||
      error.code === 'envelope_invalid')
  );
}

async function openCommittedImportReceipt(
  intentId: string,
  ciphertext: string,
  storage: WorkflowSealedStorage,
): Promise<CommittedImportReceiptPayload> {
  const bytes = Buffer.from(ciphertext, 'base64');
  if (!isWorkflowSealedEnvelope(bytes)) {
    throw new CommittedImportReceiptUnopenableError(
      intentId,
      new Error('Committed import receipt is not a sealed envelope.'),
    );
  }
  let plaintext: Buffer;
  try {
    plaintext = await storage.open(
      'metadata',
      { purpose: COMMIT_RECEIPT_AAD_PURPOSE, intentId },
      bytes,
    );
  } catch (error) {
    if (isPermanentOpenFailure(error))
      throw new CommittedImportReceiptUnopenableError(intentId, error);
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new CommittedImportReceiptUnopenableError(
      intentId,
      new Error('Committed import receipt payload is not valid JSON.'),
    );
  }
  if (isFromNewerVersion(parsed))
    throw new Error('Committed import receipt is from a newer version.');
  const validated = parseCommittedImportReceiptPayload(parsed);
  if (!validated)
    throw new CommittedImportReceiptUnopenableError(
      intentId,
      new Error('Committed import receipt payload is invalid.'),
    );
  return validated;
}

interface CommittedImportReceiptRecoveryDependencies {
  readonly replays: () => CorePipelineDefinitionReplayControls | null;
  readonly registry: () => WorkflowChatRegistry;
  readonly storage: () => WorkflowSealedStorage;
}

const receiptDependencies: CommittedImportReceiptRecoveryDependencies = {
  replays: () => peekDesktopCanopyRuntime()?.pipelineDefinitionReplays ?? null,
  registry: () => getWorkflowChatRegistry(),
  storage: () => getWorkflowSealedStorage(),
};

class CommittedImportReplayUnavailableError extends Error {
  declare readonly cause?: unknown;
  public readonly reason = 'replay_unavailable';

  public constructor(intentId: string, cause: unknown) {
    super(
      `Kept the committed import ${intentId} for the next recovery (replay_unavailable): its receipt or draft could not be settled yet.`,
    );
    this.cause = cause;
    this.name = 'CommittedImportReplayUnavailableError';
  }
}

interface CommittedImportFinalizeContext {
  readonly intentId: string;
  readonly recovery: 'live' | 'replay';
  readonly skipReplayReceiptPublication?: boolean;
}

async function finalizeDesktopCommittedImportReceipt(
  commitReceiptCiphertext: string,
  context: CommittedImportFinalizeContext,
): Promise<void> {
  try {
    await settleCommittedImportReceipt(commitReceiptCiphertext, context);
  } catch (error) {
    if (error instanceof CommittedImportReceiptUnopenableError) throw error;
    if (context.skipReplayReceiptPublication !== true)
      throw new CommittedImportReplayUnavailableError(context.intentId, error);
    throw error;
  }
}

async function settleCommittedImportReceipt(
  commitReceiptCiphertext: string,
  context: CommittedImportFinalizeContext,
): Promise<void> {
  const payload = await openCommittedImportReceipt(
    context.intentId,
    commitReceiptCiphertext,
    receiptDependencies.storage(),
  );
  const ownerResult = confirmCommittedUserPipelineOwnerDurable(
    payload.definitionId,
    payload.owner,
  );
  if (!ownerResult.ok) {
    throw new Error(ownerResult.message);
  }
  const publishRecoveredReceipt = context.skipReplayReceiptPublication !== true;
  const replays = publishRecoveredReceipt
    ? receiptDependencies.replays()
    : null;
  if (publishRecoveredReceipt) {
    if (!replays) {
      throw new Error(
        'Pipeline replay ledger is not ready to publish the recovered import receipt.',
      );
    }
    await replays.recordRecoveredReceipt({
      operation: 'core.pipeline.definition.import',
      key: payload.callerKey,
      fingerprint: payload.requestFingerprint,
      receipt: {
        kind: 'definition',
        definitionId: payload.definitionId,
        revision: payload.revision,
        checksum: payload.checksum,
        enabled: payload.enabled,
        sourceDefinitionId: payload.remoteDefinitionId,
        ...(payload.remoteVersion === null
          ? {}
          : { remoteVersion: payload.remoteVersion }),
      },
      ...(payload.draftKey === undefined ? {} : { pinnedUntilPromoted: true }),
    });
  }
  if (payload.draftKey !== undefined) {
    const ownerCtx = parseWorkspaceContext(payload.owner);
    if (!ownerCtx) throw new Error('Invalid workflow owner context.');
    const registry = receiptDependencies.registry();
    await registry.promoteDraftWorkflowChatScope({
      draftKey: payload.draftKey,
      owner: ownerCtx,
      receipt: {
        definitionId: payload.definitionId,
        revision: payload.revision,
        checksum: payload.checksum,
        enabled: payload.enabled,
        kind: 'import',
      },
      stagedCreate: {
        createIdempotencyKey: payload.createIdempotencyKey,
        callerKey: payload.callerKey,
        kind: 'import',
        stagedPayload: {
          remoteDefinitionId: payload.remoteDefinitionId,
          expectedRemoteVersion: payload.remoteVersion,
        },
        requestFingerprint: payload.requestFingerprint,
        expectedRemoteVersion: payload.remoteVersion,
      },
    });
    if (replays) {
      await replays.unpinPromotedReceipt(
        'core.pipeline.definition.import',
        payload.callerKey,
      );
    }
  }
}

function refuseUnversionedUndo(): StoredPipelineWriteResult<never> {
  return {
    ok: false,
    reason: 'invalid',
    message: 'An interrupted install can only be undone at a known revision.',
  };
}

export const pipelineInstallJournalEnvironment: PipelineInstallJournalEnvironment<
  InstallReceipt,
  CapabilityPackageInstallRecordV1
> = {
  getPipelineInstallIntentsDir: () => getPipelineInstallIntentsDir(),
  getDataDir: () => getDataDir(),
  getPipelineAssetsDir: (definitionId) => getPipelineAssetsDir(definitionId),
  getPipelineAssetsManifestPath: (definitionId) =>
    getPipelineAssetsManifestPath(definitionId),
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
    removeUnlistedStoredPipelineDocument: (id, expectedSha256, undoKey) =>
      dispatch().then((loaded) =>
        loaded.removeUnlistedInstalledDefinition(id, expectedSha256, undoKey),
      ),
    removeStoredPipeline: (id, options, undoKey) => {
      const expectedRevision = options?.expectedRevision;
      return typeof expectedRevision === 'number'
        ? dispatch().then((loaded) =>
            loaded.removeInstalledPipelineDefinition(
              id,
              expectedRevision,
              undoKey,
            ),
          )
        : refuseUnversionedUndo();
    },
    writeStoredPipeline: (input, options = {}, undoKey) => {
      const { id, rawContent } = input;
      const { expectedRevision } = options;
      return id !== undefined &&
        rawContent !== undefined &&
        typeof expectedRevision === 'number' &&
        options.requireExisting === true &&
        !options.prepare &&
        !options.finalize &&
        options.createId === undefined
        ? dispatch().then((loaded) =>
            loaded.restoreInstalledPipelineDefinition(
              id,
              {
                name: input.name,
                description: input.description,
                icon: input.icon,
                rawContent,
              },
              expectedRevision,
              undoKey,
            ),
          )
        : refuseUnversionedUndo();
    },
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
  finalizeCommittedImportReceipt: (commitReceiptCiphertext, context) =>
    finalizeDesktopCommittedImportReceipt(commitReceiptCiphertext, context),
  installRecords: {
    find: (owner) => findCapabilityPackageInstallByOwner(getDataDir(), owner),
    restore: (owner, expected, replacement) =>
      restorePackageInstallInDaemon(owner, expected, replacement),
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
export const openInstallDefinitionIds = journal.openInstallDefinitionIds;
export const whenPipelineInstallsRecovered =
  journal.whenPipelineInstallsRecovered;
export const whenPipelineDefinitionRecovered =
  journal.whenPipelineDefinitionRecovered;
export const pipelineDefinitionRecoveryRefusal =
  journal.pipelineDefinitionRecoveryRefusal;
export const resumeCommittedImportIntent = journal.resumeCommittedImportIntent;
export const settleLiveCommittedImportIntent =
  journal.settleLiveCommittedImportIntent;

interface UnresolvedCommittedImportFilter {
  readonly draftKey?: string;
  readonly callerKey?: string;
  readonly definitionId?: string;
  readonly owner?: string;
  readonly ignoreUnopenable?: true;
}

async function mayBelongToUnopenableImport(
  item: UnresolvedCommittedImportReceipt,
  filter: UnresolvedCommittedImportFilter,
): Promise<boolean> {
  if (filter.ignoreUnopenable) return false;
  const { draftKey } = filter;
  if (filter.definitionId !== undefined || draftKey === undefined) return true;
  if (
    item.definitionIds.every(
      (id) => inspectStoredPipelineDocument(id).kind === 'absent',
    )
  )
    return false;
  const owner =
    filter.owner === undefined ? null : parseWorkspaceContext(filter.owner);
  if (!owner) return true;
  let draft: DraftWorkflowState;
  try {
    draft = await receiptDependencies
      .registry()
      .getDraftWorkflowState(draftKey, owner);
  } catch {
    return true;
  }
  return (
    draft.kind === 'staged' &&
    draft.stagedCreate.kind === 'import' &&
    (item.remoteId === undefined ||
      draft.stagedCreate.stagedPayload.remoteDefinitionId ===
        buildSharedPipelineId(CANOPY_CLOUD_SERVER_ID, item.remoteId))
  );
}

export async function findUnresolvedCommittedImport(
  filter: UnresolvedCommittedImportFilter,
): Promise<{
  readonly intentId: string;
  readonly payload: CommittedImportReceiptPayload | null;
  readonly unreadable?: true;
} | null> {
  const pending = journal.listUnresolvedCommittedReceipts();
  if (pending.length === 0) return null;
  let unreadableFallback: {
    readonly intentId: string;
    readonly payload: null;
    readonly unreadable: true;
  } | null = null;
  for (const item of pending) {
    if (
      filter.definitionId !== undefined &&
      !item.definitionIds.includes(filter.definitionId)
    )
      continue;
    try {
      const payload = await openCommittedImportReceipt(
        item.intentId,
        item.commitReceiptCiphertext,
        receiptDependencies.storage(),
      );
      if (
        (filter.owner !== undefined && payload.owner !== filter.owner) ||
        (filter.definitionId !== undefined &&
          payload.definitionId !== filter.definitionId)
      ) {
        continue;
      }
      if (
        (filter.definitionId !== undefined &&
          filter.draftKey === undefined &&
          filter.callerKey === undefined) ||
        (filter.draftKey !== undefined &&
          payload.draftKey === filter.draftKey) ||
        (filter.callerKey !== undefined &&
          payload.callerKey === filter.callerKey)
      ) {
        return { intentId: item.intentId, payload };
      }
    } catch (error) {
      if (
        error instanceof CommittedImportReceiptUnopenableError &&
        !(await mayBelongToUnopenableImport(item, filter))
      )
        continue;
      unreadableFallback ??= {
        intentId: item.intentId,
        payload: null,
        unreadable: true,
      };
    }
  }
  return unreadableFallback;
}

export async function beginPipelineInstallIntent(
  source: PipelineInstallIntentSource,
): Promise<PipelineInstallIntent> {
  const intent = await journal.beginPipelineInstallIntent(source);
  return {
    ...intent,
    async finish(
      markerClears,
      subscription,
      commitReceiptCiphertext,
      finishOptions,
    ): Promise<void> {
      await intent.finish(
        markerClears,
        subscription && {
          ...subscription,
          observedLedgerVersion: await readCommittedInstallSubscriptionVersion({
            kind: 'pipeline',
            ...subscription,
          }),
        },
        commitReceiptCiphertext,
        finishOptions,
      );
    },
  };
}
