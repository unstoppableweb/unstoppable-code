import type { SidebarItem } from '../types';

export function hasVisibleWorkspaceContent(workspace: SidebarItem): boolean {
  if (workspace.type === 'cowork') {
    return (workspace.workEntryCount ?? 0) > 0;
  }
  return workspace.worktrees.some((worktree) => worktree.hidden !== true);
}

export function isRetiredTemporaryWorkspace(workspace: SidebarItem): boolean {
  return (
    workspace.type === 'multi-repo' &&
    canRetireTemporaryWorkspace(workspace) &&
    workspace.worktrees.length === 0 &&
    (workspace.archivedContainerCount ?? 0) === 0
  );
}

export function canRetireTemporaryWorkspace(workspace: {
  type: SidebarItem['type'];
  temporary?: boolean;
  alwaysShow?: boolean;
}): boolean {
  return (
    workspace.type === 'multi-repo' &&
    workspace.temporary === true &&
    workspace.alwaysShow !== true
  );
}
