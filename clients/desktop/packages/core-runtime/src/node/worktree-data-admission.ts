import { CanopyOperationError } from '../runtime/errors';
import { worktreeDataFenceKey } from './filesystem/worktree-fence-key';

export interface WorktreeDataScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface WorktreeDataWrite {
  /**
   * Whether the write creates the scope's data file where there was none.
   * Asked only once the fence has admitted the write.
   */
  creates(this: void): Promise<boolean>;
}

/**
 * Admission for a daemon writer of a worktree's data (plans, review state,
 * detected plans). A write is refused while desktop holds the data for
 * deletion, through the fence's dataCleanup hold, and a write that would
 * create a missing data file is refused for a worktree that no longer
 * exists, so a late write never brings deleted data back. An update to an
 * existing file needs only the fence. The fence admits first, and whether
 * the write creates the file is read after: a hold published meanwhile waits
 * for this write, so the file can't be deleted between the check and the
 * write. The returned release runs once the write settles.
 */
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
