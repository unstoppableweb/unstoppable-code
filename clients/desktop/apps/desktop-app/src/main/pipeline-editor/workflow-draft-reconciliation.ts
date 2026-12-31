import type { AcknowledgeWorkflowDraftReconciliationResult } from '@canopy/desktop-shared/types';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { inspectStoredPipelineDocument } from '@canopy/execution-engine/pipelines/store';
import type { PipelinePromotedReconciliation } from '@canopy/pipeline-interop/stored-pipelines';
import {
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isRecord } from '../lib/type-guards';
import { validateId } from '../lib/validation';
import {
  getWorkflowChatRegistry,
  WorkflowDraftReconciliationError,
  type DraftWorkflowState,
  type PromoteDraftWorkflowChatScopeInput,
  type WorkflowChatRegistry,
} from './workflow-chat-registry';
import {
  assertWorkflowChatScopeAccess,
  isSameWorkspaceContext,
  selectedWorkflowOwnerNow,
  selectedWorkflowSelectionRevisionNow,
  withWorkflowScopeSelectionLock,
} from './workflow-scope-access';
import { withPipelineScheduleGuard } from '../pipelines/pipeline-schedule-guard';
import { getPipelineUpsertIntentStore } from '../pipelines/pipeline-upsert-intents';
import {
  findUnresolvedCommittedImport,
  resumeCommittedImportIntent,
  type CommittedImportReceiptPayload,
} from '../pipelines/pipeline-install-intents';
import { readUserPipelineMetadata } from '../pipelines/pipeline-local-metadata-store';
import { WorkflowChatScopeOwnerChangedError } from './workflow-scope-resolution';

const MAX_DRAFT_KEY_LENGTH = 128;
const USER_PIPELINE_ID = /^[A-Za-z0-9_-]+$/;

function invalidArgument(label: string): Error {
  return classifyError(new Error(`Invalid ${label}`), 'input.not_accepted');
}

export interface ParsedWorkflowDraftReconciliationRequest {
  readonly draftKey: string;
  readonly definitionId: string;
  readonly reconciledRevision: number;
}

export function parseAcknowledgeWorkflowDraftReconciliationRequest(
  value: unknown,
): ParsedWorkflowDraftReconciliationRequest {
  if (!isRecord(value))
    throw invalidArgument('workflow draft reconciliation request');
  const { draftKey, definitionId, reconciledRevision } = value;
  if (typeof draftKey !== 'string' || draftKey.length > MAX_DRAFT_KEY_LENGTH)
    throw invalidArgument('draftKey');
  try {
    validateId(draftKey, 'draftKey');
  } catch {
    throw invalidArgument('draftKey');
  }
  if (typeof definitionId !== 'string' || !USER_PIPELINE_ID.test(definitionId))
    throw invalidArgument('definitionId');
  if (
    typeof reconciledRevision !== 'number' ||
    !Number.isSafeInteger(reconciledRevision) ||
    reconciledRevision < 0
  )
    throw invalidArgument('reconciledRevision');
  return { draftKey, definitionId, reconciledRevision };
}

function defaultReadStoredRevision(definitionId: string): number | null {
  const inspected = inspectStoredPipelineDocument(definitionId);
  return inspected.kind === 'stored' ? inspected.revision : null;
}

export const INTERRUPTED_DRAFT_SAVE_MESSAGE =
  'This workflow changed after an interrupted save. Reload and reconcile before saving again.';

export async function readPendingWorkflowDraftReconciliation(
  definitionId: string,
  owner: WorkspaceContext,
  latestRevision?: number,
): Promise<PipelinePromotedReconciliation | null> {
  const recovery = await readWorkflowDraftRecovery(
    definitionId,
    owner,
    latestRevision,
    getWorkflowChatRegistry(),
    false,
  );
  return recovery?.reconciliation ?? null;
}

export async function findWorkflowDraftChatKeyForSavedId(
  definitionId: string,
  owner: WorkspaceContext,
  registry: WorkflowChatRegistry,
): Promise<string | null> {
  const recovery = await readWorkflowDraftRecovery(
    definitionId,
    owner,
    undefined,
    registry,
    true,
  );
  return recovery?.draftKey ?? null;
}

async function readWorkflowDraftRecovery(
  definitionId: string,
  owner: WorkspaceContext,
  latestRevision: number | undefined,
  registry: WorkflowChatRegistry,
  includeSettling: boolean,
): Promise<{
  readonly draftKey: string;
  readonly reconciliation?: PipelinePromotedReconciliation;
} | null> {
  const candidates = await registry.getDraftReconciliationCandidates(
    definitionId,
    owner,
  );
  if (candidates.kind === 'conflict') {
    return {
      draftKey: candidates.draftKey,
      reconciliation: {
        id: definitionId,
        draftKey: candidates.draftKey,
        kind: 'upsert',
        baseRevision: candidates.conflict.baseRevision,
        latestRevision:
          latestRevision ??
          defaultReadStoredRevision(definitionId) ??
          candidates.conflict.observedRevision,
        reconciliationRequired: true,
        reason: 'revision_conflict',
      },
    };
  }
  // A failed journal cleanup can leave the scope promoted. Reopening the
  // saved workflow must still offer reconciliation until the claim is gone.
  const unresolved = await findUnresolvedCommittedImport({
    definitionId,
    owner: serializeWorkspaceContext(owner),
  });
  const imported = unresolved?.payload;
  if (imported?.draftKey !== undefined) {
    const draft = await registry.getDraftWorkflowState(
      imported.draftKey,
      owner,
    );
    if (matchesPromotedImport(draft, imported)) {
      return {
        draftKey: imported.draftKey,
        reconciliation: {
          id: definitionId,
          draftKey: imported.draftKey,
          kind: 'import',
          baseRevision: imported.revision,
          latestRevision:
            latestRevision ??
            defaultReadStoredRevision(definitionId) ??
            imported.revision,
          reason: 'import_unreconciled',
          reconciliationRequired: true,
        },
      };
    }
  }
  if (candidates.drafts.length === 0) return null;
  const revision = latestRevision ?? defaultReadStoredRevision(definitionId);
  if (revision === null) return null;
  for (const draft of candidates.drafts) {
    const receipt = await readVerifiedStagedSave(draft, definitionId, revision);
    if (receipt) {
      return {
        draftKey: draft.draftKey,
        reconciliation: {
          id: definitionId,
          draftKey: draft.draftKey,
          kind: receipt.kind,
          baseRevision: receipt.revision,
          latestRevision: revision,
          reconciliationRequired: true,
          reason: 'revision_conflict',
        },
      };
    }
    if (
      includeSettling &&
      (await matchesStagedSaveIntent(draft, definitionId, revision))
    )
      return { draftKey: draft.draftKey };
  }
  return null;
}

function matchesPromotedImport(
  draft: DraftWorkflowState,
  receipt: CommittedImportReceiptPayload,
): boolean {
  return (
    draft.kind === 'promoted' &&
    draft.stagedCreate.kind === 'import' &&
    draft.stagedCreate.callerKey === receipt.callerKey &&
    draft.stagedCreate.requestFingerprint === receipt.requestFingerprint &&
    draft.promotedDefinitionId === receipt.definitionId &&
    draft.promotedRevision === receipt.revision &&
    draft.promotedChecksum === receipt.checksum
  );
}

async function matchesStagedSaveIntent(
  draft: Extract<DraftWorkflowState, { kind: 'staged' }>,
  definitionId: string,
  liveRevision: number,
): Promise<boolean> {
  const staged = draft.stagedCreate;
  const owner = serializeWorkspaceContext(draft.owner);
  if (staged.kind === 'upsert') {
    const intent = await getPipelineUpsertIntentStore().readIntent(
      staged.callerKey,
    );
    return (
      intent?.kind === 'create' &&
      intent.definitionId === definitionId &&
      intent.owner === owner &&
      intent.draftKey === draft.draftKey &&
      intent.requestFingerprint === staged.requestFingerprint &&
      intent.targetRevision <= liveRevision
    );
  }
  const pending = await findUnresolvedCommittedImport({
    callerKey: staged.callerKey,
    owner,
  });
  const receipt = pending?.payload;
  return (
    receipt != null &&
    receipt.definitionId === definitionId &&
    receipt.draftKey === draft.draftKey &&
    receipt.requestFingerprint === staged.requestFingerprint &&
    receipt.revision <= liveRevision
  );
}

function stagedSaveOperation(
  kind: 'upsert' | 'import',
): 'core.pipeline.definition.upsert' | 'core.pipeline.definition.import' {
  return kind === 'import'
    ? 'core.pipeline.definition.import'
    : 'core.pipeline.definition.upsert';
}

export async function resolveStagedWorkflowEditorId(
  draft: Extract<DraftWorkflowState, { kind: 'staged' }>,
): Promise<string | null> {
  const receipt = await readVerifiedStagedSave(draft);
  return receipt?.definitionId ?? null;
}

async function readVerifiedStagedSave(
  draft: Extract<DraftWorkflowState, { kind: 'staged' }>,
  expectedDefinitionId?: string,
  knownLiveRevision?: number,
): Promise<PromoteDraftWorkflowChatScopeInput['receipt'] | null> {
  const staged = draft.stagedCreate;
  const operation = stagedSaveOperation(staged.kind);
  const replays = getDesktopCanopyRuntime().pipelineDefinitionReplays;
  const lookup = await replays.getReceipt(operation, staged.callerKey);
  if (
    lookup.status !== 'found' ||
    lookup.fingerprint !== staged.requestFingerprint ||
    (lookup.receipt.kind !== 'definition' &&
      lookup.receipt.kind !== 'enablement') ||
    (expectedDefinitionId !== undefined &&
      lookup.receipt.definitionId !== expectedDefinitionId) ||
    lookup.receipt.checksum === undefined ||
    lookup.receipt.enabled === undefined ||
    (await readUserPipelineMetadata(lookup.receipt.definitionId, 'ownership'))
      ?.owner !== serializeWorkspaceContext(draft.owner) ||
    !replays.isReceiptStored(operation, staged.callerKey)
  )
    return null;
  const { definitionId } = lookup.receipt;
  const liveRevision =
    knownLiveRevision ?? defaultReadStoredRevision(definitionId);
  if (liveRevision === null || lookup.receipt.revision > liveRevision)
    return null;
  return {
    definitionId,
    revision: lookup.receipt.revision,
    checksum: lookup.receipt.checksum,
    enabled: lookup.receipt.enabled,
    kind: staged.kind,
  };
}

/** Adopt a staged save using its pinned core receipt and the loaded revision. */
async function promoteReconciledStagedSave(
  request: ParsedWorkflowDraftReconciliationRequest,
  draft: Extract<DraftWorkflowState, { kind: 'staged' }>,
  registry: WorkflowChatRegistry,
  beforeCommit: () => Promise<void>,
): Promise<void> {
  const receipt = await readVerifiedStagedSave(
    draft,
    request.definitionId,
    request.reconciledRevision,
  );
  if (!receipt) {
    throw new WorkflowDraftReconciliationError(
      'Could not verify the saved workflow for this draft.',
    );
  }
  const staged = draft.stagedCreate;
  await beforeCommit();
  await registry.promoteDraftWorkflowChatScope({
    draftKey: request.draftKey,
    owner: draft.owner,
    expectedStagedScopeId: draft.scopeId,
    stagedCreate: staged,
    beforeCommit,
    receipt,
  });
  if (staged.kind === 'import') return;
  try {
    await getPipelineUpsertIntentStore().removeIntent(staged.callerKey);
  } catch (error) {
    logMainProcessWarn(
      '[workflow-draft-reconciliation] Could not retire the reconciled create intent',
      error,
    );
    // Recovery can retire this intent using the durable promotion record.
    return;
  }
  await getDesktopCanopyRuntime()
    .pipelineDefinitionReplays.unpinPromotedReceipt(
      stagedSaveOperation(staged.kind),
      staged.callerKey,
    )
    .catch(() => undefined);
}

async function settleReconciledImport(
  request: ParsedWorkflowDraftReconciliationRequest,
  owner: WorkspaceContext,
  registry: WorkflowChatRegistry,
  verifyLoadedRevision: () => Promise<void>,
): Promise<void> {
  const draft = await registry.getDraftWorkflowState(request.draftKey, owner);
  if (draft.kind !== 'promoted' || draft.stagedCreate.kind !== 'import') return;
  if (draft.promotedDefinitionId !== request.definitionId)
    throw new WorkflowDraftReconciliationError(
      'The draft belongs to a different saved workflow.',
    );
  const pending = await findUnresolvedCommittedImport({
    callerKey: draft.stagedCreate.callerKey,
    definitionId: request.definitionId,
    owner: serializeWorkspaceContext(owner),
  });
  if (pending) {
    if (
      pending.payload?.draftKey !== request.draftKey ||
      !matchesPromotedImport(draft, pending.payload)
    )
      throw new WorkflowDraftReconciliationError(
        'Could not verify the install record for this workflow.',
      );
    await verifyLoadedRevision();
    await resumeCommittedImportIntent(pending.intentId);
  }
  await getDesktopCanopyRuntime()
    .pipelineDefinitionReplays.unpinPromotedReceipt(
      'core.pipeline.definition.import',
      draft.stagedCreate.callerKey,
    )
    .catch(() => undefined);
}

/**
 * Main-verified transition clearing `interruptedUpsertConflict` on a promoted
 * workflow draft once the editor has reloaded the live stored workflow
 * (CAN-8244 phase 02a). Keeps `promotedRevision` strictly immutable.
 */
export async function acknowledgeWorkflowDraftReconciliationForRenderer(
  value: unknown,
  options: {
    readonly registry?: WorkflowChatRegistry;
    readonly readStoredRevision?: (
      definitionId: string,
    ) => Promise<number | null> | number | null;
  } = {},
): Promise<AcknowledgeWorkflowDraftReconciliationResult> {
  const request = parseAcknowledgeWorkflowDraftReconciliationRequest(value);
  const registry = options.registry ?? getWorkflowChatRegistry();
  const readStoredRevision =
    options.readStoredRevision ?? defaultReadStoredRevision;

  const owner = selectedWorkflowOwnerNow();
  const selectionRevision = selectedWorkflowSelectionRevisionNow();
  if (!owner) throw new WorkflowChatScopeOwnerChangedError();
  const stillSelected = (): void => {
    const now = selectedWorkflowOwnerNow();
    if (
      !now ||
      !isSameWorkspaceContext(now, owner) ||
      selectedWorkflowSelectionRevisionNow() !== selectionRevision
    )
      throw new WorkflowChatScopeOwnerChangedError();
  };

  const draftState = await registry.getDraftWorkflowState(
    request.draftKey,
    owner,
  );
  stillSelected();
  if (draftState.kind === 'none') {
    throw new WorkflowDraftReconciliationError(
      'Workflow draft has not been promoted.',
    );
  }
  await assertWorkflowChatScopeAccess(
    PIPELINE_EDITOR_PROJECT_ID,
    draftState.scopeId,
  );
  stillSelected();
  const verifyLoadedRevision = async (): Promise<void> => {
    stillSelected();
    const liveRevision = await readStoredRevision(request.definitionId);
    if (liveRevision !== request.reconciledRevision) {
      throw new WorkflowDraftReconciliationError(
        'Stored workflow revision changed before reconciliation committed.',
      );
    }
    stillSelected();
  };

  // Serialize against workflow definition writes on `request.definitionId`
  // and revalidate both workspace selection and the live stored revision at
  // the atomic registry commit point (`beforeCommit` / `beforeInstall`) so a
  // stale owner switch or concurrent revision advance aborts before disk
  // install and leaves the conflict latch intact.
  const acknowledged = await withPipelineScheduleGuard(
    request.definitionId,
    () =>
      withWorkflowScopeSelectionLock(async () => {
        if (draftState.kind === 'staged') {
          await promoteReconciledStagedSave(
            request,
            draftState,
            registry,
            verifyLoadedRevision,
          );
        }
        if (draftState.stagedCreate.kind === 'import')
          await settleReconciledImport(
            request,
            owner,
            registry,
            verifyLoadedRevision,
          );
        return registry.acknowledgeWorkflowDraftReconciliation({
          draftKey: request.draftKey,
          owner,
          definitionId: request.definitionId,
          reconciledRevision: request.reconciledRevision,
          readStoredRevision: async (definitionId) => {
            stillSelected();
            return readStoredRevision(definitionId);
          },
          beforeCommit: verifyLoadedRevision,
        });
      }),
  );

  return {
    cleared: acknowledged.cleared,
    definitionId: acknowledged.record.promotedDefinitionId,
    promotedRevision: acknowledged.record.promotedRevision,
  };
}
