import type { WorktreeData } from '@canopy/desktop-shared/types';
import {
  removeWorkspaceWorktrees,
  updateWorkspaceWorktree,
  updateWorkspaceWorktrees,
} from './workspace-persistence';
import { refuseWorktreeCreation } from '@canopy/core-runtime/node/worktree/worktree-creation-selection';
import {
  applyReservedWorktreeRecordTo,
  applyWorktreeCreationReservationTo,
  applyWorktreeCreationSetupTo,
  removesReservedWorktree,
  type WorktreeCreationRecordRefusal,
} from './worktree-record-decision-apply';
import type {
  ReservedWorktreeTarget,
  WorktreeCreationPromoteDecision,
  WorktreeCreationReservationDecision,
  WorktreeCreationReservationOutcome,
  WorktreeCreationReservationPreconditions,
  WorktreeCreationReservationRemovalDecision,
  WorktreeCreationSetupDecision,
  WorktreeRecordTarget,
} from './worktree-record-decisions';

function refuse(refusal: WorktreeCreationRecordRefusal): never {
  if (refusal.reason === 'checkout-reserved')
    refuseWorktreeCreation(
      'checkout-reserved',
      'Checkout path is already in use',
    );
  refuseWorktreeCreation(
    'branch-reserved',
    `Branch name "${refusal.branchName}" is already in use or invalid`,
  );
}

export async function applyWorktreeCreationReservation(
  workspaceId: string,
  decision: WorktreeCreationReservationDecision,
  preconditions: WorktreeCreationReservationPreconditions,
  beforeWrite?: () => void,
  options?: {
    persistCollisionCleanup?: false;
    onListLockHeld?: (elapsedMs: number) => void;
    localSandboxEnabled?: boolean;
  },
): Promise<WorktreeCreationReservationOutcome> {
  const pass: WorktreeCreationReservationOutcome = { status: 'reserved' };
  const { expectedRevision } = preconditions;
  await updateWorkspaceWorktrees(
    workspaceId,
    (rows) => {
      const next = applyWorktreeCreationReservationTo(rows, decision);
      if ('refusal' in next) refuse(next.refusal);
      pass.status = next.status;
      return next.worktrees;
    },
    {
      requireAuthoritativeRead: true,
      shouldWrite:
        options?.persistCollisionCleanup === false
          ? (): boolean => pass.status !== 'collision'
          : undefined,
      sidebarItemGroupId: decision.sidebarItemGroupId,
      newItemId: decision.worktree.uuid,
      beforeWrite,
      onListLockHeld: options?.onListLockHeld,
      localSandboxEnabled: options?.localSandboxEnabled,
      w5Commit: {
        operation: 'core.worktree.create',
        expectedRevisions:
          expectedRevision === undefined
            ? undefined
            : [
                {
                  resource: { kind: 'worktrees', workspaceId },
                  revision: expectedRevision,
                },
              ],
      },
    },
  );
  return pass;
}

export async function applyReservedWorktreeRecord(
  target: ReservedWorktreeTarget,
  decision: WorktreeCreationSetupDecision,
): Promise<boolean> {
  const pass = { updated: false };
  await updateWorkspaceWorktrees(
    target.workspaceId,
    (rows) => {
      const next = applyReservedWorktreeRecordTo(
        rows,
        { uuid: target.worktreeId, createdAt: target.createdAt },
        decision,
      );
      if ('refusal' in next) refuse(next.refusal);
      pass.updated = next.updated;
      return next.worktrees;
    },
    { requireAuthoritativeRead: true, requireExistingList: true },
  );
  return pass.updated;
}

export function applyWorktreeSetupRecord(
  target: WorktreeRecordTarget,
  decision: WorktreeCreationPromoteDecision,
): Promise<boolean> {
  return updateWorkspaceWorktree(target.workspaceId, target.worktreeId, (row) =>
    applyWorktreeCreationSetupTo(row, decision),
  );
}

export async function applyReservedWorktreeRemoval(
  target: ReservedWorktreeTarget,
  decision: WorktreeCreationReservationRemovalDecision,
): Promise<boolean> {
  const reserved = { uuid: target.worktreeId, createdAt: target.createdAt };
  const shouldRemove = (row: WorktreeData): boolean =>
    removesReservedWorktree(row, reserved);
  const removed = decision.remainingWorktreeOrder
    ? await removeWorkspaceWorktrees(
        target.workspaceId,
        shouldRemove,
        decision.remainingWorktreeOrder,
        decision.expectedRemainingWorktreeOrder,
      )
    : await removeWorkspaceWorktrees(target.workspaceId, shouldRemove);
  return removed.length > 0;
}
