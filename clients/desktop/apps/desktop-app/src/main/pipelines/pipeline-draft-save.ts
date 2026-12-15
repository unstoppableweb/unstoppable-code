/**
 * Draft-scoped save, promotion, receipt replay, and conflict reconciliation
 * for `saveEditorPipeline` (CAN-8244 phase 02a).
 *
 * When a workflow editor save carries `input.draftKey`, this module:
 * 1. Recovers pending version-7 import receipts and sealed upsert intents
 *    before inspecting draft state or admitting retries.
 * 2. Validates the active `draft:<draftKey>` scope and pins ownership to
 *    `draft:<draftKey>.owner` (failing closed on invalid, retired, or
 *    cross-owner draft keys).
 * 3. Handles all three draft states:
 *    - Case 1 (already promoted): unconditionally rejects every save while
 *      `interruptedUpsertConflict` is latched; validates identical create/
 *      import or post-promotion retries against stored `(revision, checksum,
 *      enabled)` (and rejects checksum-less legacy receipts without rerunning);
 *      refuses unreconciled post-import payloads (`import_unreconciled`); and
 *      runs keyed revision-checked updates at `input.expectedRevision ??
 *      promotedRevision` while keeping `promotedRevision` immutable.
 *    - Case 2 (unpromoted first save or identical retry): stages
 *      `StagedDraftWorkflowCreate`, submits keyed `saveUserPipeline` /
 *      `importRemotePipeline`, and promotes `draft:<draftKey>` -> `user:<id>`.
 *    - Case 3 (unpromoted with amended payload): reconciles the staged key
 *      against pending intents and the replay ledger before either promoting
 *      and delegating to Case 1 or minting a fresh key on definitive
 *      non-commit.
 */
import { randomUUID } from 'node:crypto';
import {
  CANOPY_OUTCOME_UNKNOWN_MESSAGE,
  CanopyOutcomeUnknownError,
} from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  pipelineDefinitionChecksum,
  pipelineDefinitionReplayKey,
  pipelineDefinitionRequestFingerprint,
  type PipelineDefinitionWriteOperation,
} from '@canopy/core-runtime/node/pipeline';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { inspectStoredPipelineDocument } from '@canopy/execution-engine/pipelines/store';
import type {
  IPCResultWithOutcome,
  PipelineInfo,
  PipelinePromotedReconciliation,
  PipelineSaveInput,
} from '@canopy/execution-engine/types/pipeline';
import type {
  PipelineDefinitionImportParams,
  PipelineDefinitionUpsertParams,
} from '@canopy/protocol/canopy-core';
import type {
  WorkflowProvenanceAuthor,
  WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { CANOPY_CLOUD_SERVER_ID } from '@canopy/desktop-shared/constants/canopy-cloud';
import { buildSharedPipelineId } from '@canopy/desktop-shared/pipelines/shared-pipeline-id';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import {
  importRemotePipeline,
  isPipelineDefinitionNotFound,
  PIPELINE_DEFINITION_DESKTOP_CALLER,
  pipelineWriteErrorMessage,
  readDesktopPipelineSnapshot,
  saveUserPipeline,
} from '../canopy-runtime/pipeline-definition-dispatch';
import { readPreferencesFile } from '../lib/preferences-store';
import { getPipelineUpsertIntentStore } from './pipeline-upsert-intents';
import { validateId } from '../lib/validation';
import {
  getWorkflowChatRegistry,
  type PromotedDraftWorkflowRecord,
  type StagedDraftWorkflowCreate,
  type WorkflowChatScope,
} from '../pipeline-editor/workflow-chat-registry';
import {
  INTERRUPTED_DRAFT_SAVE_MESSAGE,
  readPendingWorkflowDraftReconciliation,
} from '../pipeline-editor/workflow-draft-reconciliation';
import {
  assertWorkflowChatScopeAccess,
  selectedWorkflowOwnerNow,
  selectedWorkflowSelectionRevisionNow,
} from '../pipeline-editor/workflow-scope-access';
import {
  findUnresolvedCommittedImport,
  resumeCommittedImportIntent,
  whenPipelineInstallsRecovered,
} from './pipeline-install-intents';
import {
  getUserPipelineOwner,
  selectedOwnerContext,
  validatePipelineOwnerTargetsOnSave,
} from './pipeline-owner-policy';
import { pipelineResourceContextEnabled } from './resource-lanes';
import { withWorkflowInstallAuthor } from './workflow-install-provenance';
import { withPipelineScheduleGuard } from './pipeline-schedule-guard';

const MAX_DRAFT_KEY_LENGTH = 128;

// Serializes draft save recovery, staging, dispatch, and promotion per
// (owner, draftKey) so concurrent saves on the same draft cannot mint two keys
// or create duplicate workflows.
const draftSaveLocks = new Map<string, Promise<void>>();

async function withDraftSaveLock<T>(
  ownerContext: string,
  draftKey: string,
  run: () => Promise<T>,
): Promise<T> {
  const lockKey = JSON.stringify([ownerContext, draftKey]);
  const previous = draftSaveLocks.get(lockKey) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  draftSaveLocks.set(lockKey, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (draftSaveLocks.get(lockKey) === tail) {
      draftSaveLocks.delete(lockKey);
    }
  }
}

export interface DraftEditorSaveCallbacks {
  readonly recordUserSave: (
    saved: Pick<PipelineInfo, 'id' | 'revision'>,
    ownerContext: string,
    existingUserPipelineId: string | undefined,
  ) => Promise<void>;
  readonly checkScheduleRefusal: (
    pipelineId: string,
    input: PipelineSaveInput,
  ) => Promise<IPCResultWithOutcome<PipelineInfo> | null>;
  readonly afterExistingPipelineSaved: (
    saved: PipelineInfo,
    name: string,
    provenance?: WorkflowProvenanceAuthor,
  ) => Promise<void>;
  readonly withCrudTelemetry: <T>(
    action: 'create' | 'update',
    hasPipelineId: boolean,
    run: () => Promise<T>,
  ) => Promise<T>;
}

function promotedReconciliation(
  params: Omit<PipelinePromotedReconciliation, 'reconciliationRequired'>,
): PipelinePromotedReconciliation {
  return { ...params, reconciliationRequired: true };
}

function upsertFingerprint(
  input: PipelineSaveInput,
  definitionId: string | null,
  expectedRevision: number | null,
): string {
  const params: PipelineDefinitionUpsertParams = {
    definitionId,
    expectedRevision,
    scope: {},
    source: 'user',
    name: input.name,
    description: input.description,
    icon: input.icon,
    format: 'yaml',
    document: input.rawContent ?? { pipeline: input.content },
    _meta: { idempotencyKey: 'fingerprint' },
  };
  return pipelineDefinitionRequestFingerprint(params);
}

function importFingerprint(
  remoteDefinitionId: string,
  expectedRemoteVersion: string | null,
  nameOverride: string | null,
  definitionId: string | undefined,
): string {
  const params: PipelineDefinitionImportParams = {
    remoteDefinitionId,
    targetScope: {},
    expectedRemoteVersion,
    nameOverride,
    ...(definitionId === undefined ? {} : { definitionId }),
    _meta: { idempotencyKey: 'fingerprint' },
  };
  return pipelineDefinitionRequestFingerprint(params);
}

async function readLiveStoredPipelineState(definitionId: string): Promise<{
  readonly revision: number | null;
  readonly checksum: string | null;
  readonly enabled: boolean;
}> {
  const prefs = await readPreferencesFile();
  const enabled = !prefs.disabledPipelineIds.includes(definitionId);
  const inspected = inspectStoredPipelineDocument(definitionId);
  if (inspected.kind !== 'stored') {
    return { revision: null, checksum: null, enabled };
  }
  return {
    revision: inspected.revision,
    checksum: pipelineDefinitionChecksum(inspected.rawContent),
    enabled,
  };
}

async function hasLegacyChecksumlessReceipt(
  operation: PipelineDefinitionWriteOperation,
  callerKey: string | undefined,
): Promise<boolean> {
  if (callerKey === undefined) return false;
  const lookup =
    await getDesktopCanopyRuntime().pipelineDefinitionReplays.getReceipt(
      operation,
      callerKey,
    );
  return (
    lookup.status === 'found' &&
    (lookup.receipt.kind === 'definition' ||
      lookup.receipt.kind === 'enablement') &&
    lookup.receipt.checksum === undefined
  );
}

/**
 * Finalizes a committed draft-keyed upsert (first create or post-promotion
 * update) through the same sealed-intent finalizer used by startup recovery.
 * Keeps the sealed intent on disk and returns `outcome: 'unknown'` if the
 * registry receipt or promotion cannot be durably persisted.
 */
async function settleCommittedDraftUpsert(params: {
  readonly kind: 'create' | 'update';
  readonly draftKey: string;
  readonly draftScope: WorkflowChatScope;
  readonly definitionId: string;
  readonly fallbackRevision: number;
  readonly callerKey: string;
  readonly requestFingerprint: string;
  readonly stagedCreate?: StagedDraftWorkflowCreate;
}): Promise<IPCResultWithOutcome<PipelineInfo> | null> {
  const {
    kind,
    draftKey,
    draftScope,
    definitionId,
    fallbackRevision,
    callerKey,
    requestFingerprint,
    stagedCreate,
  } = params;
  const intentStore = getPipelineUpsertIntentStore();
  let settled: Awaited<ReturnType<typeof intentStore.recoverIntent>>;
  try {
    settled = await intentStore.recoverIntent(callerKey);
  } catch {
    return {
      success: false,
      outcome: 'unknown',
      error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
    };
  }
  if (settled !== null) {
    if (settled.kind === 'committed') return null;
    if (settled.kind === 'conflict') {
      return {
        success: false,
        error:
          'This workflow changed after that save completed. Reload and reconcile before saving again.',
        promotedPipeline: promotedReconciliation({
          id: settled.definitionId,
          kind: 'upsert',
          baseRevision: settled.baseRevision,
          latestRevision: settled.observedRevision,
          reason: 'revision_conflict',
        }),
      };
    }
    return {
      success: false,
      outcome: 'unknown',
      error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
    };
  }

  // No sealed intent on disk (e.g. core replayed an already-committed key):
  // settle from the committed replay receipt, falling back to live state only
  // when no replay entry exists.
  const registry = getWorkflowChatRegistry();
  const replays = getDesktopCanopyRuntime().pipelineDefinitionReplays;
  const lookup = await replays.getReceipt(
    'core.pipeline.definition.upsert',
    callerKey,
  );
  const live = await readLiveStoredPipelineState(definitionId);
  const committedRevision =
    lookup.status === 'found' &&
    (lookup.receipt.kind === 'definition' ||
      lookup.receipt.kind === 'enablement')
      ? lookup.receipt.revision
      : fallbackRevision;
  const committedChecksum =
    lookup.status === 'found' &&
    (lookup.receipt.kind === 'definition' ||
      lookup.receipt.kind === 'enablement') &&
    lookup.receipt.checksum !== undefined
      ? lookup.receipt.checksum
      : live.checksum;
  const committedEnabled =
    lookup.status === 'found' &&
    (lookup.receipt.kind === 'definition' ||
      lookup.receipt.kind === 'enablement') &&
    lookup.receipt.enabled !== undefined
      ? lookup.receipt.enabled
      : live.enabled;
  if (committedChecksum === null) {
    return {
      success: false,
      outcome: 'unknown',
      error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
    };
  }
  try {
    if (kind === 'create') {
      await registry.promoteDraftWorkflowChatScope({
        draftKey,
        owner: draftScope.owner,
        receipt: {
          definitionId,
          revision: committedRevision,
          checksum: committedChecksum,
          enabled: committedEnabled,
          kind: 'upsert',
        },
        ...(stagedCreate ? { stagedCreate } : {}),
      });
    } else {
      await registry.recordDraftPostPromotionReceipt(
        draftKey,
        draftScope.owner,
        {
          definitionId,
          revision: committedRevision,
          checksum: committedChecksum,
          enabled: committedEnabled,
          requestFingerprint,
          callerKey,
        },
      );
    }
  } catch {
    return {
      success: false,
      outcome: 'unknown',
      error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
    };
  }
  await replays
    .unpinPromotedReceipt('core.pipeline.definition.upsert', callerKey)
    .catch(() => undefined);
  return null;
}

/**
 * Replays a committed draft create/import or post-promotion update only after
 * an authorized core definition read (re-checking share access and workspace
 * context) and a write-guarded synchronous revalidation of revision, checksum,
 * and enabled state so neither revoked shares nor intervening agent writes can
 * be returned or stamped with person approval.
 */
async function replayVerifiedPromotedSave(params: {
  readonly definitionId: string;
  readonly operation: PipelineDefinitionWriteOperation;
  readonly callerKey: string | undefined;
  readonly expectedRevision: number;
  readonly expectedChecksum: string;
  readonly expectedEnabled: boolean;
  readonly reconciliationKind: 'upsert' | 'import';
  readonly baseRevision: number;
  readonly latestRevision: number;
  readonly mismatchMessage: string;
  readonly ownerContext: string;
  readonly syncAfterExistingSave?: {
    readonly name: string;
    readonly provenance?: WorkflowProvenanceAuthor;
  };
  readonly callbacks: DraftEditorSaveCallbacks;
}): Promise<IPCResultWithOutcome<PipelineInfo>> {
  const {
    definitionId,
    operation,
    callerKey,
    expectedRevision,
    expectedChecksum,
    expectedEnabled,
    reconciliationKind,
    baseRevision,
    latestRevision,
    mismatchMessage,
    ownerContext,
    syncAfterExistingSave,
    callbacks,
  } = params;

  const replayResult = await withPipelineScheduleGuard(
    definitionId,
    async (): Promise<IPCResultWithOutcome<PipelineInfo>> => {
      const legacyChecksumless = await hasLegacyChecksumlessReceipt(
        operation,
        callerKey,
      );
      let snapshot: Awaited<ReturnType<typeof readDesktopPipelineSnapshot>>;
      try {
        snapshot = await readDesktopPipelineSnapshot(
          definitionId,
          {},
          PIPELINE_DEFINITION_DESKTOP_CALLER,
        );
      } catch (error) {
        if (isPipelineDefinitionNotFound(error)) {
          return {
            success: false,
            error: mismatchMessage,
            promotedPipeline: promotedReconciliation({
              id: definitionId,
              kind: reconciliationKind,
              baseRevision,
              latestRevision,
              reason: 'receipt_mismatch',
            }),
          };
        }
        return {
          success: false,
          error: pipelineWriteErrorMessage(error),
        };
      }
      const prefs = await readPreferencesFile();
      const enabled = !prefs.disabledPipelineIds.includes(definitionId);
      // Re-inspect on disk synchronously after all awaits while holding the
      // workflow write guard so no intervening revision can be stamped.
      const verified = inspectStoredPipelineDocument(definitionId);
      const verifiedRevision =
        verified.kind === 'stored' ? verified.revision : latestRevision;
      const matches =
        !legacyChecksumless &&
        snapshot.data.info.source === 'user' &&
        verified.kind === 'stored' &&
        snapshot.data.info.revision === verified.revision &&
        pipelineDefinitionChecksum(verified.rawContent) === snapshot.checksum &&
        verified.revision === expectedRevision &&
        snapshot.checksum === expectedChecksum &&
        enabled === expectedEnabled;
      if (!matches) {
        return {
          success: false,
          error: mismatchMessage,
          promotedPipeline: promotedReconciliation({
            id: definitionId,
            kind: reconciliationKind,
            baseRevision,
            latestRevision: verifiedRevision,
            reason: 'receipt_mismatch',
          }),
        };
      }
      const verifiedInfo: PipelineInfo = {
        ...snapshot.data.info,
        revision: verified.revision,
      };
      await callbacks.recordUserSave(
        { id: definitionId, revision: verified.revision },
        ownerContext,
        definitionId,
      );
      return { success: true, data: verifiedInfo };
    },
  );

  if (replayResult.success && replayResult.data && syncAfterExistingSave) {
    await callbacks.afterExistingPipelineSaved(
      replayResult.data,
      syncAfterExistingSave.name,
      syncAfterExistingSave.provenance,
    );
  }
  return replayResult;
}

async function handlePromotedDraftSave(params: {
  readonly draftKey: string;
  readonly draftScope: WorkflowChatScope;
  readonly ownerContext: string;
  readonly promoted: PromotedDraftWorkflowRecord;
  readonly input: PipelineSaveInput;
  readonly provenance?: WorkflowProvenanceAuthor;
  readonly restoreProvenance?: { readonly log?: WorkflowProvenanceLog };
  readonly callbacks: DraftEditorSaveCallbacks;
}): Promise<IPCResultWithOutcome<PipelineInfo>> {
  const {
    draftKey,
    draftScope,
    ownerContext,
    promoted,
    input,
    provenance,
    restoreProvenance,
    callbacks,
  } = params;
  const definitionId = promoted.promotedDefinitionId;

  if (input.id !== undefined && input.id !== definitionId) {
    return {
      success: false,
      error: 'Workflow draft key does not match the target workflow.',
    };
  }
  if (pipelineResourceContextEnabled()) {
    const storedOwner = await getUserPipelineOwner(definitionId);
    if (storedOwner !== ownerContext) {
      return {
        success: false,
        error: 'This workflow belongs to another owner.',
      };
    }
  }

  const live = await readLiveStoredPipelineState(definitionId);
  const latestRevision = live.revision ?? promoted.promotedRevision;

  // 1. Unconditional interrupted-save conflict guard: every save attempt
  // (regardless of expectedRevision or payload) is blocked until main's
  // acknowledgeWorkflowDraftReconciliation clears interruptedUpsertConflict.
  if (promoted.interruptedUpsertConflict !== undefined) {
    return {
      success: false,
      error: INTERRUPTED_DRAFT_SAVE_MESSAGE,
      promotedPipeline: promotedReconciliation({
        id: definitionId,
        kind: 'upsert',
        baseRevision: promoted.interruptedUpsertConflict.baseRevision,
        latestRevision,
        reason: 'revision_conflict',
      }),
    };
  }

  const remoteDefinitionId =
    input.sourceRemoteId !== undefined
      ? buildSharedPipelineId(CANOPY_CLOUD_SERVER_ID, input.sourceRemoteId)
      : undefined;
  const isImportRequest = remoteDefinitionId !== undefined;
  const expectedRemoteVersion = input.expectedRemoteVersion ?? null;

  // 2. Identical retry of the original staged create or import.
  const isIdenticalCreateRetry =
    promoted.stagedCreate.kind === 'import'
      ? isImportRequest &&
        remoteDefinitionId !== undefined &&
        importFingerprint(
          remoteDefinitionId,
          expectedRemoteVersion,
          input.name,
          undefined,
        ) === promoted.stagedCreate.requestFingerprint
      : !isImportRequest &&
        input.expectedRevision === undefined &&
        upsertFingerprint(input, null, null) ===
          promoted.stagedCreate.requestFingerprint;

  if (isIdenticalCreateRetry) {
    const createOp: PipelineDefinitionWriteOperation =
      promoted.stagedCreate.kind === 'import'
        ? 'core.pipeline.definition.import'
        : 'core.pipeline.definition.upsert';
    return replayVerifiedPromotedSave({
      definitionId,
      operation: createOp,
      callerKey: promoted.stagedCreate.callerKey,
      expectedRevision: promoted.promotedRevision,
      expectedChecksum: promoted.promotedChecksum,
      expectedEnabled: promoted.promotedEnabled,
      reconciliationKind: promoted.stagedCreate.kind,
      baseRevision: promoted.promotedRevision,
      latestRevision,
      mismatchMessage:
        'This workflow changed after the original save completed. Reload the latest version before saving again.',
      ownerContext,
      callbacks,
    });
  }

  // 3. Unreconciled post-import payload (or attempting a fresh import on an
  // already promoted draft without reconciling first).
  if (
    (promoted.stagedCreate.kind === 'import' &&
      input.expectedRevision === undefined) ||
    isImportRequest
  ) {
    return {
      success: false,
      error:
        'This draft already imported a shared workflow. Reload the imported workflow before saving changes.',
      promotedPipeline: promotedReconciliation({
        id: definitionId,
        kind: promoted.stagedCreate.kind,
        baseRevision: promoted.promotedRevision,
        latestRevision,
        reason: 'import_unreconciled',
      }),
    };
  }

  // Legacy retries without a revision can only replay an already committed
  // receipt. The promotion revision never authorizes a new write.
  const receiptBaseRevision =
    input.expectedRevision ?? promoted.promotedRevision;
  const updateFingerprint = upsertFingerprint(
    input,
    definitionId,
    receiptBaseRevision,
  );
  const existingPostReceipt = Object.prototype.hasOwnProperty.call(
    promoted.postPromotionReceipts,
    updateFingerprint,
  )
    ? promoted.postPromotionReceipts[updateFingerprint]
    : undefined;

  if (existingPostReceipt !== undefined) {
    return replayVerifiedPromotedSave({
      definitionId,
      operation: 'core.pipeline.definition.upsert',
      callerKey: existingPostReceipt.callerKey,
      expectedRevision: existingPostReceipt.revision,
      expectedChecksum: existingPostReceipt.checksum,
      expectedEnabled: existingPostReceipt.enabled,
      reconciliationKind: 'upsert',
      baseRevision: receiptBaseRevision,
      latestRevision,
      mismatchMessage:
        'This workflow changed after that save completed. Reload the latest version before saving again.',
      ownerContext,
      syncAfterExistingSave: { name: input.name, provenance },
      callbacks,
    });
  }

  const baseRevision = input.expectedRevision;
  if (typeof baseRevision !== 'number') {
    return {
      success: false,
      error:
        'This draft was already saved. Reload the saved workflow before saving changes.',
      promotedPipeline: promotedReconciliation({
        id: definitionId,
        kind: 'upsert',
        baseRevision: promoted.promotedRevision,
        latestRevision,
        reason: 'revision_conflict',
      }),
    };
  }

  const ownerRefusal = await validatePipelineOwnerTargetsOnSave(
    input.content,
    ownerContext,
  );
  if (ownerRefusal !== null) return { success: false, error: ownerRefusal };

  const updateIdempotencyKey = randomUUID();
  const updateCallerKey = pipelineDefinitionReplayKey(
    PIPELINE_DEFINITION_DESKTOP_CALLER,
    updateIdempotencyKey,
  );

  const result = await withPipelineScheduleGuard(definitionId, async () => {
    const pending = await readPendingWorkflowDraftReconciliation(
      definitionId,
      draftScope.owner,
    );
    if (pending) {
      return {
        success: false,
        error: INTERRUPTED_DRAFT_SAVE_MESSAGE,
        promotedPipeline: pending,
      };
    }
    const refusal = await callbacks.checkScheduleRefusal(definitionId, input);
    if (refusal) return refusal;
    const saved = await callbacks.withCrudTelemetry('update', true, () =>
      saveUserPipeline(
        {
          id: definitionId,
          expectedRevision: baseRevision,
          name: input.name,
          description: input.description,
          icon: input.icon,
          content: input.content,
          ...(input.rawContent === undefined
            ? {}
            : { rawContent: input.rawContent }),
          idempotencyKey: updateIdempotencyKey,
          draftKey,
        },
        PIPELINE_DEFINITION_DESKTOP_CALLER,
        {
          author: null,
          owner: ownerContext,
          provenance,
          ...(restoreProvenance ? { restoreProvenance } : {}),
        },
      ),
    );
    if (saved.success && saved.data) {
      const settlementFailure = await settleCommittedDraftUpsert({
        kind: 'update',
        draftKey,
        draftScope,
        definitionId: saved.data.id,
        fallbackRevision: saved.data.revision ?? baseRevision + 1,
        callerKey: updateCallerKey,
        requestFingerprint: updateFingerprint,
      });
      if (settlementFailure !== null) return settlementFailure;
      await callbacks.recordUserSave(saved.data, ownerContext, definitionId);
    }
    return saved;
  });

  if (result.success && result.data) {
    await callbacks.afterExistingPipelineSaved(
      result.data,
      input.name,
      provenance,
    );
    return result;
  }

  if ('revisionRefused' in result && result.revisionRefused) {
    const refreshed = await readLiveStoredPipelineState(definitionId);
    return {
      success: false,
      error: result.error,
      promotedPipeline: promotedReconciliation({
        id: definitionId,
        kind: 'upsert',
        baseRevision,
        latestRevision: refreshed.revision ?? latestRevision,
        reason: 'revision_conflict',
      }),
    };
  }

  return 'markerRefused' in result && result.markerRefused
    ? { success: false, error: result.error }
    : result;
}

/**
 * Executes a draft-keyed `saveEditorPipeline` save with recovery, staging,
 * promotion, receipt replay validation, and conflict reconciliation guards.
 */
export async function saveDraftEditorPipeline(params: {
  readonly input: PipelineSaveInput & { readonly draftKey: string };
  readonly provenance?: WorkflowProvenanceAuthor;
  readonly restoreProvenance?: { readonly log?: WorkflowProvenanceLog };
  readonly newPipelineOwner?: string;
  readonly callbacks: DraftEditorSaveCallbacks;
}): Promise<IPCResultWithOutcome<PipelineInfo>> {
  const { input, provenance, restoreProvenance, newPipelineOwner, callbacks } =
    params;
  const { draftKey, expectedDraftSelection } = input;

  if (draftKey.length === 0 || draftKey.length > MAX_DRAFT_KEY_LENGTH) {
    return { success: false, error: 'Invalid draftKey.' };
  }
  try {
    validateId(draftKey, 'draftKey');
    if (input.sourceRemoteId !== undefined) {
      validateId(input.sourceRemoteId, 'sourceRemoteId');
    }
  } catch (error) {
    return { success: false, error: pipelineWriteErrorMessage(error) };
  }

  const selectionMatches = (): boolean => {
    if (expectedDraftSelection === undefined) return true;
    const selected = selectedWorkflowOwnerNow();
    return (
      selected !== null &&
      expectedDraftSelection?.owner === serializeWorkspaceContext(selected) &&
      Number.isSafeInteger(expectedDraftSelection.revision) &&
      expectedDraftSelection.revision === selectedWorkflowSelectionRevisionNow()
    );
  };
  const selectionChanged = {
    success: false,
    error: 'Workspace changed while saving.',
  };
  if (!selectionMatches()) return selectionChanged;
  const rawCallerOwner =
    expectedDraftSelection?.owner ??
    newPipelineOwner ??
    (await selectedOwnerContext());
  const callerOwner = parseWorkspaceContext(rawCallerOwner);
  if (!callerOwner) {
    return { success: false, error: 'No workspace owner is selected.' };
  }

  const callerOwnerContext = serializeWorkspaceContext(callerOwner);
  return withDraftSaveLock(callerOwnerContext, draftKey, async () => {
    if (!selectionMatches()) return selectionChanged;
    // Wait for the one-time startup install-journal recovery barrier, then
    // recover only unresolved committed import receipts and sealed upsert
    // intents scoped to this (owner, draftKey). Because we hold the per-draft
    // lock above, no live writer exists for this draft, and live imports or
    // writes belonging to other drafts are never touched or rolled back.
    try {
      await whenPipelineInstallsRecovered();
    } catch {
      return {
        success: false,
        outcome: 'unknown',
        error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
      };
    }

    const unresolvedImport = await findUnresolvedCommittedImport({
      draftKey,
      owner: callerOwnerContext,
    });
    if (unresolvedImport !== null) {
      if (unresolvedImport.unreadable) {
        return {
          success: false,
          outcome: 'unknown',
          error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
        };
      }
      await resumeCommittedImportIntent(unresolvedImport.intentId).catch(
        () => undefined,
      );
      const stillUnresolved = await findUnresolvedCommittedImport({
        draftKey,
        owner: callerOwnerContext,
      });
      if (stillUnresolved !== null) {
        return {
          success: false,
          outcome: 'unknown',
          error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
        };
      }
    }

    const intentStore = getPipelineUpsertIntentStore();
    const seenIntentCallers = new Set<string>();
    for (;;) {
      const pendingUpsert = await intentStore.findUnresolvedIntent({
        draftKey,
        owner: callerOwnerContext,
      });
      if (pendingUpsert === null) break;
      if (
        pendingUpsert.unreadable ||
        seenIntentCallers.has(pendingUpsert.callerKey)
      ) {
        return {
          success: false,
          outcome: 'unknown',
          error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
        };
      }
      seenIntentCallers.add(pendingUpsert.callerKey);
      let outcome: Awaited<ReturnType<typeof intentStore.recoverIntent>>;
      try {
        outcome = await intentStore.recoverIntent(pendingUpsert.callerKey);
      } catch {
        return {
          success: false,
          outcome: 'unknown',
          error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
        };
      }
      if (outcome?.kind === 'unresolved') {
        return {
          success: false,
          outcome: 'unknown',
          error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
        };
      }
    }

    const registry = getWorkflowChatRegistry();
    const draftScope = await registry.getActiveDraftScope(
      draftKey,
      callerOwner,
    );
    if (!draftScope) {
      return {
        success: false,
        error:
          'This workflow draft is no longer active for the selected owner.',
      };
    }
    if (newPipelineOwner === undefined) {
      try {
        await assertWorkflowChatScopeAccess(
          PIPELINE_EDITOR_PROJECT_ID,
          draftScope.scopeId,
        );
      } catch (error) {
        return { success: false, error: pipelineWriteErrorMessage(error) };
      }
    }

    const ownerContext = serializeWorkspaceContext(draftScope.owner);
    const draftState = await registry.getDraftWorkflowState(
      draftKey,
      draftScope.owner,
    );
    if (!selectionMatches()) return selectionChanged;

    // Case 1: Draft is already promoted.
    if (draftState.kind === 'promoted') {
      return handlePromotedDraftSave({
        draftKey,
        draftScope,
        ownerContext,
        promoted: draftState,
        input,
        provenance,
        restoreProvenance,
        callbacks,
      });
    }

    if (input.id !== undefined) {
      return {
        success: false,
        error:
          'An unpromoted workflow draft cannot target an existing workflow id.',
      };
    }
    const remoteDefinitionId =
      input.sourceRemoteId !== undefined
        ? buildSharedPipelineId(CANOPY_CLOUD_SERVER_ID, input.sourceRemoteId)
        : undefined;
    const isImportRequest = remoteDefinitionId !== undefined;
    const currentKind: 'import' | 'upsert' = isImportRequest
      ? 'import'
      : 'upsert';
    const expectedRemoteVersion = input.expectedRemoteVersion ?? null;
    const currentFingerprint =
      isImportRequest && remoteDefinitionId !== undefined
        ? importFingerprint(
            remoteDefinitionId,
            expectedRemoteVersion,
            input.name,
            undefined,
          )
        : upsertFingerprint(input, null, null);

    let activeStaged: StagedDraftWorkflowCreate;

    // Case 2 & Case 3: Unpromoted draft (staged or fresh).
    if (draftState.kind === 'staged') {
      const staged = draftState.stagedCreate;
      const stagedOp: PipelineDefinitionWriteOperation =
        staged.kind === 'import'
          ? 'core.pipeline.definition.import'
          : 'core.pipeline.definition.upsert';
      const replays = getDesktopCanopyRuntime().pipelineDefinitionReplays;
      const lookup = await replays.getReceipt(stagedOp, staged.callerKey);

      if (lookup.status === 'in_flight' || lookup.status === 'expired') {
        return {
          success: false,
          outcome: 'unknown',
          error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
        };
      }

      if (lookup.status === 'found') {
        if (
          lookup.receipt.kind !== 'definition' &&
          lookup.receipt.kind !== 'enablement'
        ) {
          return {
            success: false,
            outcome: 'unknown',
            error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
          };
        }
        const live = await readLiveStoredPipelineState(
          lookup.receipt.definitionId,
        );
        const latestRevision = live.revision ?? lookup.receipt.revision;
        if (lookup.receipt.checksum === undefined) {
          return {
            success: false,
            error:
              'This workflow save could not be verified after an upgrade. Reload the workflow before saving again.',
            promotedPipeline: promotedReconciliation({
              id: lookup.receipt.definitionId,
              kind: staged.kind,
              baseRevision: lookup.receipt.revision,
              latestRevision,
              reason: 'receipt_mismatch',
            }),
          };
        }
        let promoted: PromotedDraftWorkflowRecord;
        try {
          promoted = await registry.promoteDraftWorkflowChatScope({
            draftKey,
            owner: draftScope.owner,
            receipt: {
              definitionId: lookup.receipt.definitionId,
              revision: lookup.receipt.revision,
              checksum: lookup.receipt.checksum,
              enabled: lookup.receipt.enabled ?? live.enabled,
              kind: staged.kind,
            },
            stagedCreate: staged,
          });
        } catch {
          return {
            success: false,
            outcome: 'unknown',
            error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
          };
        }
        await replays
          .unpinPromotedReceipt(stagedOp, staged.callerKey)
          .catch(() => undefined);
        return handlePromotedDraftSave({
          draftKey,
          draftScope,
          ownerContext,
          promoted,
          input,
          provenance,
          restoreProvenance,
          callbacks,
        });
      }

      // Staged key did not commit. Identical retry reuses staged key; amended
      // payload mints a fresh key (never reusing createIdempotencyKey).
      if (
        staged.kind === currentKind &&
        staged.requestFingerprint === currentFingerprint
      ) {
        activeStaged = staged;
      } else {
        const nextKey = randomUUID();
        const nextStaged: StagedDraftWorkflowCreate = {
          createIdempotencyKey: nextKey,
          callerKey: pipelineDefinitionReplayKey(
            PIPELINE_DEFINITION_DESKTOP_CALLER,
            nextKey,
          ),
          kind: currentKind,
          stagedPayload:
            isImportRequest && remoteDefinitionId !== undefined
              ? {
                  remoteDefinitionId,
                  expectedRemoteVersion,
                  nameOverride: input.name,
                }
              : { name: input.name },
          requestFingerprint: currentFingerprint,
          ...(isImportRequest ? { expectedRemoteVersion } : {}),
        };
        const replaced = await registry.stageDraftWorkflowCreate(
          draftKey,
          draftScope.owner,
          nextStaged,
          { replaceExisting: true },
        );
        activeStaged = replaced.stagedCreate;
      }
    } else {
      const createKey = randomUUID();
      const staged: StagedDraftWorkflowCreate = {
        createIdempotencyKey: createKey,
        callerKey: pipelineDefinitionReplayKey(
          PIPELINE_DEFINITION_DESKTOP_CALLER,
          createKey,
        ),
        kind: currentKind,
        stagedPayload:
          isImportRequest && remoteDefinitionId !== undefined
            ? {
                remoteDefinitionId,
                expectedRemoteVersion,
                nameOverride: input.name,
              }
            : { name: input.name },
        requestFingerprint: currentFingerprint,
        ...(isImportRequest ? { expectedRemoteVersion } : {}),
      };
      const stored = await registry.stageDraftWorkflowCreate(
        draftKey,
        draftScope.owner,
        staged,
      );
      activeStaged = stored.stagedCreate;
    }

    const replays = getDesktopCanopyRuntime().pipelineDefinitionReplays;

    if (isImportRequest && remoteDefinitionId !== undefined) {
      try {
        const install = (): Promise<PipelineInfo> =>
          importRemotePipeline({
            remoteDefinitionId,
            expectedRemoteVersion,
            nameOverride: input.name,
            owner: { owner: ownerContext, agentAuthor: null },
            idempotencyKey: activeStaged.createIdempotencyKey,
            draftKey,
          });
        const installed = provenance
          ? await withWorkflowInstallAuthor(
              { ...provenance, sourceRef: remoteDefinitionId },
              install,
            )
          : await install();
        const pendingImport = await findUnresolvedCommittedImport({
          draftKey,
          owner: ownerContext,
        });
        if (pendingImport !== null) {
          await resumeCommittedImportIntent(pendingImport.intentId).catch(
            () => undefined,
          );
          if (
            (await findUnresolvedCommittedImport({
              draftKey,
              owner: ownerContext,
            })) !== null
          ) {
            return {
              success: false,
              outcome: 'unknown',
              error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
            };
          }
        }
        const postImportState = await registry.getDraftWorkflowState(
          draftKey,
          draftScope.owner,
        );
        if (postImportState.kind !== 'promoted') {
          const live = await readLiveStoredPipelineState(installed.id);
          if (live.checksum === null) {
            return {
              success: false,
              outcome: 'unknown',
              error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
            };
          }
          try {
            await registry.promoteDraftWorkflowChatScope({
              draftKey,
              owner: draftScope.owner,
              receipt: {
                definitionId: installed.id,
                revision: installed.revision ?? 0,
                checksum: live.checksum,
                enabled: live.enabled,
                kind: 'import',
              },
              stagedCreate: activeStaged,
            });
          } catch {
            return {
              success: false,
              outcome: 'unknown',
              error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
            };
          }
          await replays
            .unpinPromotedReceipt(
              'core.pipeline.definition.import',
              activeStaged.callerKey,
            )
            .catch(() => undefined);
        }
        await callbacks.recordUserSave(installed, ownerContext, undefined);
        return { success: true, data: installed };
      } catch (error) {
        if (error instanceof CanopyOutcomeUnknownError) {
          return {
            success: false,
            outcome: 'unknown',
            error: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
          };
        }
        if (
          error instanceof CanopyOperationError &&
          error.payload.code === 'core.pipeline.receiptMismatch'
        ) {
          const lookup = await replays.getReceipt(
            'core.pipeline.definition.import',
            activeStaged.callerKey,
          );
          if (
            lookup.status === 'found' &&
            (lookup.receipt.kind === 'definition' ||
              lookup.receipt.kind === 'enablement')
          ) {
            const live = await readLiveStoredPipelineState(
              lookup.receipt.definitionId,
            );
            return {
              success: false,
              error: pipelineWriteErrorMessage(error),
              promotedPipeline: promotedReconciliation({
                id: lookup.receipt.definitionId,
                kind: 'import',
                baseRevision: lookup.receipt.revision,
                latestRevision: live.revision ?? lookup.receipt.revision,
                reason: 'receipt_mismatch',
              }),
            };
          }
        }
        return { success: false, error: pipelineWriteErrorMessage(error) };
      }
    }

    const ownerRefusal = await validatePipelineOwnerTargetsOnSave(
      input.content,
      ownerContext,
    );
    if (ownerRefusal !== null) return { success: false, error: ownerRefusal };

    const saved = await callbacks.withCrudTelemetry('create', false, () =>
      saveUserPipeline(
        {
          name: input.name,
          description: input.description,
          icon: input.icon,
          content: input.content,
          ...(input.rawContent === undefined
            ? {}
            : { rawContent: input.rawContent }),
          owner: { owner: ownerContext, agentAuthor: null },
          idempotencyKey: activeStaged.createIdempotencyKey,
          draftKey,
        },
        PIPELINE_DEFINITION_DESKTOP_CALLER,
        {
          author: null,
          owner: ownerContext,
          provenance,
          ...(restoreProvenance ? { restoreProvenance } : {}),
        },
      ),
    );

    if (saved.success && saved.data) {
      const settlementFailure = await settleCommittedDraftUpsert({
        kind: 'create',
        draftKey,
        draftScope,
        definitionId: saved.data.id,
        fallbackRevision: saved.data.revision ?? 0,
        callerKey: activeStaged.callerKey,
        requestFingerprint: activeStaged.requestFingerprint,
        stagedCreate: activeStaged,
      });
      if (settlementFailure !== null) return settlementFailure;
      await callbacks.recordUserSave(saved.data, ownerContext, undefined);
      return { success: true, data: saved.data };
    }

    return ('revisionRefused' in saved && saved.revisionRefused) ||
      ('markerRefused' in saved && saved.markerRefused)
      ? { success: false, error: saved.error }
      : saved;
  });
}
