import type { HookDescriptor } from '@canopy/desktop-shared/types';
import { validateId } from './validation';

export interface HookRunLogRef {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly hook: HookDescriptor;
  readonly runId: string;
}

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
