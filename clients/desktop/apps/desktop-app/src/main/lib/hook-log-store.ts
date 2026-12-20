import type { HookDescriptor } from '@canopy/desktop-shared/types';
import { validateId } from './validation';

/*
 * The desktop's side of the `hook_invocations` run logs (CAN-9909). Since
 * core-daemon became the store's only writer, Electron main runs no hook and
 * holds no store, writer or path to it: it reads run history through
 * `core.initiatedWork.hookRun.history` and `.list`
 * (`canopy-runtime/daemon-hooks-route.ts`) and never opens the folder.
 */

/** The run a hook callback reports, as main names it to its listeners. */
export interface HookRunLogRef {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly hook: HookDescriptor;
  readonly runId: string;
}

/**
 * Worktree cleanup's hook log step. Main deletes nothing here: the run logs
 * sit inside the worktree's data folder, which the cleanup's worktree
 * metadata step removes as a whole (the `worktree_data` container), after
 * the hook teardown has stopped the worktree's daemon runs. It only refuses
 * identifiers that could not name a worktree.
 */
export function deleteHookRunLogsForWorktree(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  try {
    validateId(projectId, 'projectId');
    validateId(worktreeId, 'worktreeId');
  } catch (error) {
    return Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
  return Promise.resolve();
}
