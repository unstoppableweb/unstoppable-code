import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import type {
  LedgerTaskViewScope,
  LedgerViewScope,
} from '@canopy/protocol/ledger-view';

export function ledgerTaskViewScopeForContainer(
  container: LedgerContainer,
): LedgerTaskViewScope | null {
  return container.kind === 'global' ? null : taskViewScope(container);
}

export function ledgerViewScopeForContainer(
  container: LedgerContainer,
  ledgerId: string,
): LedgerViewScope {
  if (container.kind === 'global') {
    return { kind: 'global', owner: container.owner, ledgerId };
  }
  return taskViewScope(container);
}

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
