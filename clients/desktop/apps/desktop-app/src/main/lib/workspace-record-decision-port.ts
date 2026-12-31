import {
  getWorkspaceIndexRepository,
  removeWorkspaceIndexEntry,
} from './sidebar-items';
import { WorkspaceIndexUnreadableError } from './workspace-index-repository';
import { pipelineHookBindingsEnabled } from './workspace-source-record-policy';
import {
  isWorkspaceWorktreeRecentlyRemoved,
  removeWorkspaceWorktrees,
  removeWorkspaceRecords,
  updateWorkspaceConfig,
  updateWorkspaceWorktrees,
  WorkspaceConfigUnreadableError,
  type WorktreeSandboxAdmission,
} from './workspace-persistence';
import {
  applySourceChangeBindingsTo,
  applySourceChangeTargetRecordTo,
  removesSourceChangeTarget,
  admitSourceInitializationRecord,
  applySourceInitializationTo,
  applyWorkspaceConversionManifestTo,
  applySplitDestinationTo,
  removesSplitDestination,
  admitCompositionPromotion,
  admitTemporaryCompositionList,
  applyCompositionJoinRecordTo,
  applyCompositionJoinUndoTo,
  applyCompositionPromotionTo,
  applyCompositionRepositoriesUndoTo,
  applyCompositionRowsRestoreTo,
  applyCompositionSourceRecordTo,
  applyCompositionSourceUndoTo,
  applyTemporaryCompositionManifestTo,
  applyWorkspaceIndexDecisionTo,
  CompositionRecordRefusedError,
  removesCompositionRow,
} from './worktree-record-decision-apply';
import type {
  CompositionJoinRecordDecision,
  CompositionJoinRecorded,
  CompositionJoinRecordOutcome,
  CompositionSourceRecordDecision,
  CompositionSourceRecorded,
  CompositionSourceRecordOutcome,
  WorkspaceIndexDecision,
  WorkspaceIndexRemovalDecision,
  WorkspaceManifestDecision,
  WorktreeListPreconditions,
  WorktreeListRemovalDecision,
  WorktreeListRemovalOutcome,
  WorktreeListRemovalPreconditions,
  WorktreeListUpdateDecision,
  WorktreeListUpdateOutcome,
} from './worktree-record-decisions';

export async function applyWorktreeListUpdate(
  workspaceId: string,
  decision: CompositionJoinRecordDecision,
  preconditions: WorktreeListPreconditions,
  sandboxAdmission?: WorktreeSandboxAdmission,
): Promise<CompositionJoinRecordOutcome>;
export async function applyWorktreeListUpdate(
  workspaceId: string,
  decision: CompositionSourceRecordDecision,
  preconditions: WorktreeListPreconditions,
): Promise<CompositionSourceRecordOutcome>;
export async function applyWorktreeListUpdate(
  workspaceId: string,
  decision: WorktreeListUpdateDecision,
  preconditions: WorktreeListPreconditions,
  sandboxAdmission?: WorktreeSandboxAdmission,
): Promise<WorktreeListUpdateOutcome>;
export async function applyWorktreeListUpdate(
  workspaceId: string,
  decision: WorktreeListUpdateDecision,
  preconditions: WorktreeListPreconditions,
  sandboxAdmission?: WorktreeSandboxAdmission,
): Promise<
  | CompositionJoinRecordOutcome
  | CompositionSourceRecordOutcome
  | WorktreeListUpdateOutcome
> {
  switch (decision.kind) {
    case 'split.destination.reserve':
    case 'split.destination.recovery':
    case 'split.destination.promote':
    case 'split.destination.archive':
      return {
        worktrees: await updateWorkspaceWorktrees(
          workspaceId,
          (rows) =>
            applySplitDestinationTo(
              workspaceId,
              rows,
              decision,
              isWorkspaceWorktreeRecentlyRemoved(
                workspaceId,
                decision.worktree.uuid,
                decision.worktree.createdAt,
              ),
            ),
          preconditions,
        ),
      };
    case 'composition.join.record': {
      let recorded: CompositionJoinRecorded | undefined;
      const worktrees = await updateWorkspaceWorktrees(
        workspaceId,
        (rows) => {
          const pass = applyCompositionJoinRecordTo(rows, decision);
          if (pass.recorded) recorded = pass.recorded;
          return pass.worktrees;
        },
        { ...preconditions, sandboxAdmission },
      );
      return { worktrees, recorded };
    }
    case 'composition.source.record': {
      let recorded: CompositionSourceRecorded | undefined;
      const worktrees = await updateWorkspaceWorktrees(
        workspaceId,
        (rows) => {
          const pass = applyCompositionSourceRecordTo(rows, decision);
          recorded = pass.recorded;
          return pass.worktrees;
        },
        preconditions,
      );
      return { worktrees, recorded };
    }
    case 'composition.join.undo':
      return {
        worktrees: await updateWorkspaceWorktrees(
          workspaceId,
          (rows) => applyCompositionJoinUndoTo(rows, decision),
          preconditions,
        ),
      };
    case 'composition.source.undo':
      return {
        worktrees: await updateWorkspaceWorktrees(
          workspaceId,
          (rows) => applyCompositionSourceUndoTo(rows, decision),
          preconditions,
        ),
      };
    case 'composition.rows.restore':
      return {
        worktrees: await updateWorkspaceWorktrees(
          workspaceId,
          (rows) => applyCompositionRowsRestoreTo(rows, decision),
          preconditions,
        ),
      };
    case 'workspace.sourceChanges.target.record':
      return {
        worktrees: await updateWorkspaceWorktrees(
          workspaceId,
          (rows) => applySourceChangeTargetRecordTo(rows, decision),
          { ...preconditions, sandboxAdmission },
        ),
      };
    case 'composition.temporary.create':
      return {
        worktrees: await updateWorkspaceWorktrees(
          workspaceId,
          async (_rows, read) => {
            admitTemporaryCompositionList(workspaceId, read?.authority);
            try {
              await applyWorkspaceManifestDecision(
                workspaceId,
                decision.manifest,
              );
            } catch (error) {
              if (error instanceof WorkspaceConfigUnreadableError)
                throw new CompositionRecordRefusedError(
                  'configuration-unavailable',
                  error.message,
                );
              throw error;
            }
            return [];
          },
          preconditions,
        ),
      };
  }
}

export async function applyWorktreeListRemoval(
  workspaceId: string,
  decision: WorktreeListRemovalDecision,
  preconditions: WorktreeListRemovalPreconditions,
): Promise<WorktreeListRemovalOutcome> {
  const order: string[] = [];
  const rows = await removeWorkspaceWorktrees(
    workspaceId,
    (row) => {
      order.push(row.uuid);
      switch (decision.kind) {
        case 'split.destination.remove':
          return removesSplitDestination(row, decision);
        case 'composition.row.remove':
          return removesCompositionRow(row, decision);
        case 'workspace.sourceChanges.target.remove':
          return removesSourceChangeTarget(row, decision);
      }
    },
    undefined,
    undefined,
    preconditions,
  );
  return { rows, order };
}

export async function applyWorkspaceManifestDecision(
  workspaceId: string,
  decision: WorkspaceManifestDecision,
): Promise<void> {
  switch (decision.kind) {
    case 'workspace.source.initialize':
      await updateWorkspaceConfig(workspaceId, (config, read) => {
        admitSourceInitializationRecord(workspaceId, config, read.authority);
        applySourceInitializationTo(
          config,
          decision,
          pipelineHookBindingsEnabled(),
        );
      });
      return;
    case 'workspace.conversion.manifest':
      await updateWorkspaceConfig(workspaceId, (config, read) =>
        applyWorkspaceConversionManifestTo(
          workspaceId,
          config,
          read.authority,
          decision,
        ),
      );
      return;
    case 'workspace.sourceChanges.bindings':
      await updateWorkspaceConfig(
        workspaceId,
        (config, read) =>
          applySourceChangeBindingsTo(config, read.authority, decision),
        { shouldWrite: Boolean },
      );
      return;
    case 'composition.repositories.undo':
      await updateWorkspaceConfig(
        workspaceId,
        (config, read) =>
          applyCompositionRepositoriesUndoTo(
            workspaceId,
            config,
            read.authority,
            decision,
          ),
        { shouldWrite: Boolean },
      );
      return;
    case 'composition.temporary.manifest':
      await updateWorkspaceConfig(workspaceId, (config, read) =>
        applyTemporaryCompositionManifestTo(
          workspaceId,
          config,
          read.authority,
          decision,
        ),
      );
      return;
    case 'composition.promote':
      await updateWorkspaceConfig(workspaceId, async (config, read) => {
        admitCompositionPromotion(workspaceId, config, read.authority);
        try {
          await applyWorkspaceIndexDecision(decision.index);
        } catch (error) {
          if (error instanceof WorkspaceIndexUnreadableError)
            throw new CompositionRecordRefusedError(
              'index-unavailable',
              error.message,
            );
          throw error;
        }
        applyCompositionPromotionTo(config, decision);
      });
      return;
  }
}

export async function applyWorkspaceIndexDecision(
  decision: WorkspaceIndexDecision,
): Promise<void> {
  await getWorkspaceIndexRepository().update(
    ({ entries, authority, unserved }) => {
      const next = applyWorkspaceIndexDecisionTo(entries, authority, decision);
      if (next === null)
        throw new CompositionRecordRefusedError(
          'index-unavailable',
          new WorkspaceIndexUnreadableError(unserved).message,
        );
      return { result: undefined, entries: next };
    },
  );
}

export async function applyWorkspaceIndexRemoval(
  workspaceId: string,
  decision: WorkspaceIndexRemovalDecision,
): Promise<boolean> {
  switch (decision.kind) {
    case 'split.created-workspace.cleanup':
    case 'composition.destination.cleanup':
    case 'workspace.delete.index':
      return removeWorkspaceIndexEntry(workspaceId);
  }
}

export async function applyWorkspaceRecordsRemoval(
  workspaceId: string,
  decision: {
    kind:
      | 'workspace.delete.records'
      | 'split.created-workspace.records'
      | 'composition.destination.records';
  },
  options?: { deferPluginDefaultsRefresh?: true },
): Promise<void> {
  switch (decision.kind) {
    case 'workspace.delete.records':
      await removeWorkspaceRecords(workspaceId, options);
      return;
    case 'split.created-workspace.records':
    case 'composition.destination.records':
      await removeWorkspaceRecords(workspaceId);
  }
}
