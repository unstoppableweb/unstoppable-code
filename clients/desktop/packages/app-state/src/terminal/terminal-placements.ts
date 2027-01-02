import { registerTerminalClientReset } from './terminal-client-binding';

type PlacementsSettledListener = (
  projectId: string,
  worktreeId: string,
) => void;

const pendingPlacements = new Map<string, Set<symbol>>();
const settledListeners = new Set<PlacementsSettledListener>();

const placementKey = (projectId: string, worktreeId: string): string =>
  `${projectId}/${worktreeId}`;

registerTerminalClientReset((): void => {
  for (const pending of pendingPlacements.values()) pending.clear();
  pendingPlacements.clear();
});

export function beginTerminalPlacement(
  projectId: string,
  worktreeId: string,
): () => void {
  const key = placementKey(projectId, worktreeId);
  const token = Symbol('terminal-placement');
  const pending = pendingPlacements.get(key) ?? new Set<symbol>();
  pending.add(token);
  pendingPlacements.set(key, pending);
  return (): void => {
    if (!pending.delete(token) || pending.size > 0) return;
    if (pendingPlacements.get(key) === pending) pendingPlacements.delete(key);
    for (const listener of Array.from(settledListeners))
      listener(projectId, worktreeId);
  };
}

export function hasPendingTerminalPlacement(
  projectId: string,
  worktreeId: string,
): boolean {
  return pendingPlacements.has(placementKey(projectId, worktreeId));
}

export function onTerminalPlacementsSettled(
  listener: PlacementsSettledListener,
): () => void {
  settledListeners.add(listener);
  return (): void => {
    settledListeners.delete(listener);
  };
}
