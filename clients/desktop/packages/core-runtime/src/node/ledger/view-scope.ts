import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import type {
  LedgerTaskViewScope,
  LedgerViewScope,
} from '@canopy/protocol/ledger-view';

/*
 * The work scope that shows a container's Ledger (CAN-9905 LG-4): pure, so
 * the Feed on core-daemon and Electron main's views name scopes alike.
 */

/**
 * The task that shows a container's Ledger: a Work Entry occupies the
 * worktree slot, as it does for chats. Null for a global (workflow) Ledger,
 * which belongs to no task.
 */
export function ledgerTaskViewScopeForContainer(
  container: LedgerContainer,
): LedgerTaskViewScope | null {
  return container.kind === 'global' ? null : taskViewScope(container);
}

/**
 * The work scope that shows a ledger: its task, or for a global (workflow)
 * Ledger, the owner and the ledger itself, so each incarnation stays apart.
 */
export function ledgerViewScopeForContainer(
  container: LedgerContainer,
  ledgerId: string,
): LedgerViewScope {
  if (container.kind === 'global') {
    return { kind: 'global', owner: container.owner, ledgerId };
  }
  return taskViewScope(container);
}

/** The task a task container's Ledger shows in. */
function taskViewScope(
  container: Exclude<LedgerContainer, { kind: 'global' }>,
): LedgerTaskViewScope {
  switch (container.kind) {
    case 'code_worktree':
      return {
        projectId: container.workspaceId,
        worktreeId: container.worktreeId,
      };
    case 'cowork_entry':
      return {
        projectId: container.workspaceId,
        worktreeId: container.entryId,
      };
    case 'advisor_entry':
      return {
        projectId: container.appWorkspaceId,
        worktreeId: container.entryId,
      };
  }
}
