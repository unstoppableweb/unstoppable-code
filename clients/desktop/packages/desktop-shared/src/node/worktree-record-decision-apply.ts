import type {
  WorkspaceAdditionDecision,
  WorkspaceCreationDecision,
  WorkspaceSidebarWrite,
} from './worktree-record-decisions';

export function workspaceAdditionWriteFor(
  decision: WorkspaceAdditionDecision,
): WorkspaceSidebarWrite {
  const replaceOwnershipWorkspaceIds = [decision.item.id];
  return decision.scope.kind === 'workspace'
    ? {
        items: [decision.item],
        options: {
          preserveEmptyTemporary: false,
          preserveUnmentionedWorkspaceIds: true,
          replaceOwnershipWorkspaceIds,
        },
      }
    : {
        items: [...decision.scope.previousItems, decision.item],
        options: {
          preserveWorkspaceIds: decision.scope.preserveWorkspaceIds,
          replaceOwnershipWorkspaceIds,
        },
      };
}

export function workspaceCreationWriteFor(
  decision: WorkspaceCreationDecision,
): WorkspaceSidebarWrite {
  switch (decision.kind) {
    case 'workspace.create.publish':
      return {
        items: [decision.item],
        options: {
          preserveEmptyTemporary: false,
          preserveUnmentionedWorkspaceIds: true,
          replaceOwnershipWorkspaceIds: [decision.item.id],
        },
      };
    case 'workspace.import.publish':
      return {
        items: [decision.workspace, ...decision.childWorkspaces],
        options: {
          preserveEmptyTemporary: false,
          preserveUnmentionedWorkspaceIds: true,
        },
      };
  }
}

export function workspaceCreationIds(
  decision: WorkspaceCreationDecision,
): string[] {
  return workspaceCreationWriteFor(decision).items.map((item) => item.id);
}

export {
  applyReservedWorktreeRecordTo,
  applyWorktreeCreationReservationTo,
  applyWorktreeCreationSetupTo,
  removesReservedWorktree,
  type WorktreeCreationRecordRefusal,
} from '@canopy/core-runtime/node/worktree/create-record-apply';
