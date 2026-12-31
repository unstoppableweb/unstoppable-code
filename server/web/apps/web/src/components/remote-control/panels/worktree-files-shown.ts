import { useEffect, useSyncExternalStore } from 'react';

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
