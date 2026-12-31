import type { WorktreeGitReadyEvent } from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from './main-process-logging';

export interface WorktreeGitReadyHookEvent extends WorktreeGitReadyEvent {
  workspaceKind: 'single-repo' | 'multi-repo';
}

type WorktreeGitReadyHook = (
  event: WorktreeGitReadyHookEvent,
) => void | Promise<void>;

const hooks = new Set<WorktreeGitReadyHook>();

export function registerWorktreeGitReadyHook(
  hook: WorktreeGitReadyHook,
): () => void {
  hooks.add(hook);
  return () => {
    hooks.delete(hook);
  };
}

export async function publishWorktreeGitReady(
  event: WorktreeGitReadyHookEvent,
): Promise<void> {
  await Promise.all(
    Array.from(hooks, async (hook) => {
      try {
        await hook(event);
      } catch (error) {
        logMainProcessWarn('Worktree git-ready hook failed', {
          projectId: event.projectId,
          worktreeId: event.worktreeId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );
}
