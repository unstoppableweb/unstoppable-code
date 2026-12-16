import { useEffect, useSyncExternalStore } from 'react';

/**
 * Which worktrees have an Explorer shown, so a cloud chat whose pane is
 * hidden keeps its live stream (and its mid-turn files signal) while its turn
 * runs and the worktree's Explorer is on screen (CAN-9502).
 */
const shown = new Map<string, number>();
const listeners = new Set<() => void>();

const keyOf = (workspaceLocalId: string, worktreeLocalId: string): string =>
  `${workspaceLocalId}\u0000${worktreeLocalId}`;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify(): void {
  for (const listener of listeners) listener();
}

/** Counts the worktree's Explorer as shown while `visible`. */
export function useShowWorktreeFiles(
  workspaceLocalId: string,
  worktreeLocalId: string,
  visible: boolean,
): void {
  useEffect(() => {
    if (!visible) return;
    const key = keyOf(workspaceLocalId, worktreeLocalId);
    shown.set(key, (shown.get(key) ?? 0) + 1);
    notify();
    return () => {
      const left = (shown.get(key) ?? 1) - 1;
      if (left > 0) shown.set(key, left);
      else shown.delete(key);
      notify();
    };
  }, [workspaceLocalId, worktreeLocalId, visible]);
}

/** Whether an Explorer for the worktree is shown. */
export function useWorktreeFilesShown(
  workspaceLocalId: string | undefined,
  worktreeLocalId: string | undefined,
): boolean {
  return useSyncExternalStore(
    subscribe,
    () =>
      workspaceLocalId !== undefined &&
      worktreeLocalId !== undefined &&
      (shown.get(keyOf(workspaceLocalId, worktreeLocalId)) ?? 0) > 0,
    () => false,
  );
}
