const pendingWorktreeTabForks = new Map<string, number>();

function worktreeTabForkKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

export function beginPendingWorktreeTabFork(
  projectId: string,
  worktreeId: string,
): () => void {
  const key = worktreeTabForkKey(projectId, worktreeId);
  pendingWorktreeTabForks.set(key, (pendingWorktreeTabForks.get(key) ?? 0) + 1);
  let ended = false;
  return (): void => {
    if (ended) return;
    ended = true;
    const remaining = (pendingWorktreeTabForks.get(key) ?? 1) - 1;
    if (remaining <= 0) {
      pendingWorktreeTabForks.delete(key);
    } else {
      pendingWorktreeTabForks.set(key, remaining);
    }
  };
}

export function isWorktreeTabForkPending(
  projectId: string,
  worktreeId: string,
): boolean {
  return pendingWorktreeTabForks.has(worktreeTabForkKey(projectId, worktreeId));
}
