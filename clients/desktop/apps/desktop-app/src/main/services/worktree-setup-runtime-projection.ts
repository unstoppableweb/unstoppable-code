import { requestDesktopSessionSnapshotInvalidation } from './desktop-session-snapshot-invalidation';

const activeSetups = new Map<string, symbol>();

function key(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}\u0000${worktreeId}`;
}

export function beginWorktreePostCreateSetup(
  workspaceId: string,
  worktreeId: string,
): () => void {
  const setupKey = key(workspaceId, worktreeId);
  const token = Symbol(setupKey);
  const replaced = activeSetups.has(setupKey);
  activeSetups.set(setupKey, token);
  if (!replaced)
    requestDesktopSessionSnapshotInvalidation('worktree-setup.begin');
  return (): void => {
    if (activeSetups.get(setupKey) !== token) return;
    activeSetups.delete(setupKey);
    requestDesktopSessionSnapshotInvalidation('worktree-setup.end');
  };
}

export function endWorktreePostCreateSetup(
  workspaceId: string,
  worktreeId: string,
): void {
  if (activeSetups.delete(key(workspaceId, worktreeId))) {
    requestDesktopSessionSnapshotInvalidation('worktree-setup.end');
  }
}

export function isWorktreePostCreateSetupActive(
  workspaceId: string,
  worktreeId: string,
): boolean {
  return activeSetups.has(key(workspaceId, worktreeId));
}
