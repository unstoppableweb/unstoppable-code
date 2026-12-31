import type {
  WorkspaceAdditionDecision,
  WorkspaceCreationDecision,
  WorkspaceSidebarWrite,
} from './worktree-record-decisions';

// ---------------------------------------------------------------------------
// workspace-service staging (W6a1)
// ---------------------------------------------------------------------------

/**
 * The sidebar write of a find-or-create addition. Only the addition binds an
 * owner. A scoped write reserved only this workspace's files, so it keeps
 * every other entry and preserves no other empty temporary workspace, which
 * would read and write files outside its locks.
 */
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

/**
 * The addition-only sidebar write of a publication, so observer edits made
 * during provisioning survive. A create binds its owner; an import's projects
 * keep the bindings on disk.
 */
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

/** The workspaces a publication writes, whose manifests and lists its creation step locks. */
export function workspaceCreationIds(
  decision: WorkspaceCreationDecision,
): string[] {
  return workspaceCreationWriteFor(decision).items.map((item) => item.id);
}

// W6b (CAN-4947): the pure worktree creation record apply (CAN-3810), moved
// to core-runtime (CAN-10304) so the daemon applies the same records.
export {
  applyReservedWorktreeRecordTo,
  applyWorktreeCreationReservationTo,
  applyWorktreeCreationSetupTo,
  removesReservedWorktree,
  type WorktreeCreationRecordRefusal,
} from '@canopy/core-runtime/node/worktree/create-record-apply';
