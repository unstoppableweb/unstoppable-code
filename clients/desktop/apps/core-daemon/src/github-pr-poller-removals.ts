import type { DaemonPrPollerHost } from './github-pr-poller';
import type { MutationFenceRegistry } from './mutation-fence';

type Removals = Pick<
  DaemonPrPollerHost,
  'isRemovalPending' | 'removalGeneration' | 'whenRemovalSettled'
> & {
  subscribeGuardChanges(listener: () => void): () => void;
};

const keyOf = (projectId: string, worktreeId: string): string =>
  `${projectId}\0${worktreeId}`;

export function createDaemonPrPollerRemovals(
  fences: Pick<
    MutationFenceRegistry,
    'removalTargets' | 'onRemovalTargetsChanged'
  >,
): Removals {
  const generations = new Map<string, number>();
  const waiting = new Map<string, Set<() => void>>();
  const listeners = new Set<() => void>();
  let pending = new Set<string>();

  function sync(): void {
    const next = new Set(
      fences
        .removalTargets()
        .map(({ workspaceId, worktreeId }) => keyOf(workspaceId, worktreeId)),
    );
    const settled = [...pending].filter((key) => !next.has(key));
    for (const key of next)
      if (!pending.has(key))
        generations.set(key, (generations.get(key) ?? 0) + 1);
    pending = next;
    for (const key of settled) {
      const waiters = waiting.get(key);
      waiting.delete(key);
      waiters?.forEach((resolve) => resolve());
    }
    for (const listener of [...listeners]) listener();
  }

  sync();
  fences.onRemovalTargetsChanged(sync);

  return {
    isRemovalPending: (projectId, worktreeId) =>
      pending.has(keyOf(projectId, worktreeId)),
    removalGeneration: (projectId, worktreeId) =>
      generations.get(keyOf(projectId, worktreeId)) ?? 0,
    whenRemovalSettled: async (projectId, worktreeId) => {
      const key = keyOf(projectId, worktreeId);
      while (pending.has(key))
        await new Promise<void>((resolve) => {
          const waiters = waiting.get(key) ?? new Set<() => void>();
          waiters.add(resolve);
          waiting.set(key, waiters);
        });
    },
    subscribeGuardChanges: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
