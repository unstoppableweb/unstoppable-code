import { CanopyOperationError } from '../runtime/errors';
import { worktreeDataFenceKey } from './filesystem/worktree-fence-key';

export interface WorktreeDataScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface WorktreeDataWrite {
  creates(this: void): Promise<boolean>;
}

export function createWorktreeDataAdmission(options: {
  admitKey(this: void, key: string): () => void;
  worktreeExists(this: void, scope: WorktreeDataScope): boolean;
}): (
  scope: WorktreeDataScope,
  write: WorktreeDataWrite,
) => Promise<() => void> {
  return async (scope, write) => {
    const release = options.admitKey(
      worktreeDataFenceKey(scope.projectId, scope.worktreeId),
    );
    try {
      if (!options.worktreeExists(scope) && (await write.creates()))
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message:
            'This worktree no longer exists, so its data is not written again.',
          retry: { kind: 'never' },
        });
    } catch (error) {
      release();
      throw error;
    }
    return release;
  };
}
