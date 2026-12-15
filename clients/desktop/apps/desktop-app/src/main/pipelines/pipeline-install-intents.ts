/**
 * Install intent records (CAN-5633): Electron main's install journal. The
 * journal is core-runtime's `store/install-journal.ts` (CAN-7058); this
 * module builds it over main's paths, durable writes, stores and logging,
 * and keeps the exports main's callers use.
 *
 * Each port looks its function up when called, as the journal's calls did
 * before it moved.
 */
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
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
import { isDaemonPipelineDefinitionOwner } from '@canopy/core-runtime/node/pipeline';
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
} from '@canopy/core-runtime/node/pipeline/store';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { peekDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import {
  getWorkflowChatRegistry,
  type WorkflowChatRegistry,
} from '../pipeline-editor/workflow-chat-registry';
import {
  getWorkflowSealedStorage,
  isWorkflowSealedEnvelope,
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
  getPipelinePackageInstallStorePath,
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
import {
  findCapabilityPackageInstallByOwner,
  removeCapabilityPackageInstall,
  upsertCapabilityPackageInstall,
} from './pipeline-package-install-store';
import * as localPipelineService from './pipeline-service';

// Loaded on use: the dispatch imports this module and the definition
// sources, so a static import would load them with it (CAN-7524).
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

/** A run start's wait for its definition's rollback (CAN-7308) is main's job. */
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

/**
 * Sealed commit receipt payload embedded in version-7 install intents
 * (`commitReceiptCiphertext`, CAN-8244 phase 01h3). Encrypted under the
 * workflow vault `metadata` key so downgraded builds never see plaintext
 * owner, draftKey, callerKey, or idempotency details.
 */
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
  storage: WorkflowSealedStorage = getWorkflowSealedStorage(),
): Promise<string> {
  const validated = parseCommittedImportReceiptPayload(payload);
  if (!validated) throw new Error('Invalid committed import receipt payload.');
  const envelope = await storage.seal(
    'metadata',
    { purpose: COMMIT_RECEIPT_AAD_PURPOSE, intentId },
    JSON.stringify(validated),
  );
  return envelope.toString('base64');
}

export async function openCommittedImportReceipt(
  intentId: string,
  ciphertext: string,
  storage: WorkflowSealedStorage = getWorkflowSealedStorage(),
): Promise<CommittedImportReceiptPayload> {
  const bytes = Buffer.from(ciphertext, 'base64');
  if (!isWorkflowSealedEnvelope(bytes)) {
    throw new Error('Committed import receipt is not a sealed envelope.');
  }
  const plaintext = await storage.open(
    'metadata',
    { purpose: COMMIT_RECEIPT_AAD_PURPOSE, intentId },
    bytes,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new Error('Committed import receipt payload is not valid JSON.');
  }
  const validated = parseCommittedImportReceiptPayload(parsed);
  if (!validated)
    throw new Error('Committed import receipt payload is invalid.');
  return validated;
}

export interface CommittedImportReceiptRecoveryDependencies {
  readonly replays: () => CorePipelineDefinitionReplayControls | null;
  readonly registry: () => WorkflowChatRegistry;
  readonly storage: () => WorkflowSealedStorage;
}

const defaultReceiptDependencies: CommittedImportReceiptRecoveryDependencies = {
  // Main keeps no durable receipts where the daemon holds the definitions
  // (CAN-7524), so a recovered import receipt can't be published there: the
  // intent stays for a later recovery rather than recording one that is lost.
  replays: () =>
    isDaemonPipelineDefinitionOwner(hostOperatingSystem())
      ? null
      : (peekDesktopCanopyRuntime()?.pipelineDefinitionReplays ?? null),
  registry: () => getWorkflowChatRegistry(),
  storage: () => getWorkflowSealedStorage(),
};

let receiptDependencies: CommittedImportReceiptRecoveryDependencies =
  defaultReceiptDependencies;

/** Test/runtime hook to wire custom replay controls, registry, or sealed storage. */
export function setCommittedImportReceiptRecoveryDependencies(
  overrides: Partial<CommittedImportReceiptRecoveryDependencies> | null,
): void {
  receiptDependencies = overrides
    ? { ...defaultReceiptDependencies, ...overrides }
    : defaultReceiptDependencies;
}

/**
 * A committed import kept for a later recovery where the daemon holds the
 * definitions (CAN-7524): main keeps no write receipts there to publish its
 * receipt into, so the record stays and the journal reports it once a start.
 */
class CommittedImportReplayUnavailableError extends Error {
  public readonly reason = 'replay_unavailable';

  public constructor(intentId: string) {
    super(
      `Kept the committed import ${intentId} for the next recovery (replay_unavailable): this app keeps no workflow write receipts where the daemon holds the definitions.`,
    );
    this.name = 'CommittedImportReplayUnavailableError';
  }
}

async function finalizeDesktopCommittedImportReceipt(
  commitReceiptCiphertext: string,
  context: {
    readonly intentId: string;
    readonly recovery: 'live' | 'replay';
    readonly skipReplayReceiptPublication?: boolean;
  },
): Promise<void> {
  if (
    context.skipReplayReceiptPublication !== true &&
    isDaemonPipelineDefinitionOwner(hostOperatingSystem())
  )
    throw new CommittedImportReplayUnavailableError(context.intentId);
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
    // The daemon removes it once it owns the definitions (CAN-7524); a
    // refusal or an unknown outcome leaves the record for the next retry.
    removeUnlistedStoredPipelineDocument: (id, expectedSha256, undoKey) =>
      isDaemonPipelineDefinitionOwner(hostOperatingSystem())
        ? dispatch().then((loaded) =>
            loaded.removeUnlistedInstalledDefinition(
              id,
              expectedSha256,
              undoKey,
            ),
          )
        : removeUnlistedStoredPipelineDocument(id, expectedSha256),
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
        : removeStoredPipeline(id, options);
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
        : writeStoredPipeline(input, options);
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
    find: (owner) =>
      findCapabilityPackageInstallByOwner(
        getPipelinePackageInstallStorePath(),
        owner,
      ),
    upsert: (record) =>
      upsertCapabilityPackageInstall(
        getPipelinePackageInstallStorePath(),
        record,
      ),
    remove: (owner) =>
      removeCapabilityPackageInstall(
        getPipelinePackageInstallStorePath(),
        owner,
      ),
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
export const listUnresolvedCommittedImportReceipts =
  journal.listUnresolvedCommittedReceipts;
export const resumeCommittedImportIntent = journal.resumeCommittedImportIntent;
export const settleLiveCommittedImportIntent =
  journal.settleLiveCommittedImportIntent;

/**
 * Finds an unresolved version-7 committed import receipt matching `draftKey`
 * or `callerKey` (or returns any unreadable unresolved intent conservatively
 * so callers never start a duplicate import).
 */
export async function findUnresolvedCommittedImport(filter: {
  readonly draftKey?: string;
  readonly callerKey?: string;
  readonly definitionId?: string;
  readonly owner?: string;
}): Promise<{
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
    } catch {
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
      // The definition and index can both be visible after an unconfirmed
      // directory flush. Keep the install reversible until they are confirmed.
      if (
        markerClears?.length &&
        !isDaemonPipelineDefinitionOwner(hostOperatingSystem())
      )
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
        commitReceiptCiphertext,
        finishOptions,
      );
    },
  };
}
