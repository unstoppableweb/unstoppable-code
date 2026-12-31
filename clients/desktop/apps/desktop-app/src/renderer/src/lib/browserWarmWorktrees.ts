import { useBrowserStore } from '@/stores/browserStore';
import { useChatStore } from '@/stores/chatStore';

const MAX_WARM_WORKTREES = 3;

const warmWorktrees = new Map<
  string,
  { projectId: string; worktreeId: string }
>();
let evictionGeneration = 0;
let evictionQueued = false;

function releaseWarmWorktree(key: string): void {
  const entry = warmWorktrees.get(key);
  if (!entry) return;
  warmWorktrees.delete(key);
  useBrowserStore
    .getState()
    .releaseWorktreeViews(entry.projectId, entry.worktreeId);
}

export function keepBrowserWorktreeViewsWarm(
  key: string,
  projectId: string,
  worktreeId: string,
): void {
  warmWorktrees.delete(key);
  warmWorktrees.set(key, { projectId, worktreeId });
  if (!evictionQueued) {
    evictionQueued = true;
    const generation = evictionGeneration;
    queueMicrotask(() => {
      if (generation !== evictionGeneration) return;
      evictionQueued = false;
      const selected = useChatStore.getState().selectedWorktree;
      const selectedKey = selected
        ? `${selected.projectId}/${selected.worktreeId}`
        : null;
      for (const oldest of Array.from(warmWorktrees.keys())) {
        if (warmWorktrees.size <= MAX_WARM_WORKTREES) break;
        if (oldest === selectedKey) continue;
        releaseWarmWorktree(oldest);
      }
    });
  }
}

export function forgetWarmBrowserWorktree(key: string): void {
  warmWorktrees.delete(key);
}

export function resetWarmBrowserWorktreesForTest(): void {
  warmWorktrees.clear();
  evictionGeneration += 1;
  evictionQueued = false;
}
