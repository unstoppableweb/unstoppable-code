import { worktreeDataFenceKey } from '@canopy/core-runtime/node';
import { worktreeRowFor } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { WorktreeDataScope } from '@canopy/core-runtime/node/worktree-data-admission';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { MutationFenceHold } from '@canopy/protocol/canopy-core';
import type { MutationFenceRegistry } from './mutation-fence';
import {
  keepsNoWorktreeList,
  type CleanedWorktreeData,
} from './plan-detected-sources';

const HOLDS_THAT_ONLY_LOCK_THE_CHECKOUT: ReadonlySet<MutationFenceHold> =
  new Set(['splitLock']);

export function createAttachmentImportAdmission(options: {
  readonly fence: Pick<MutationFenceRegistry, 'admit' | 'removalTargets'>;
  readonly cleaned: Pick<CleanedWorktreeData, 'wasCleaned'>;
  readonly rootKey: (scope: WorktreeDataScope) => Promise<string>;
  readonly worktreeListed?: (scope: WorktreeDataScope) => boolean;
}): (scope: WorktreeDataScope) => Promise<() => void> {
  const listed =
    options.worktreeListed ??
    (({ projectId, worktreeId }: WorktreeDataScope): boolean =>
      worktreeRowFor(projectId, worktreeId) !== undefined);
  return async (scope) => {
    const key = worktreeDataFenceKey(scope.projectId, scope.worktreeId);
    const archiveHoldKey = await options.rootKey(scope).catch(() => null);
    const releases = [options.fence.admit(key)];
    const release = (): void => releases.forEach((done) => done());
    try {
      if (archiveHoldKey !== null)
        releases.push(
          options.fence.admit(
            archiveHoldKey,
            undefined,
            'fence',
            HOLDS_THAT_ONLY_LOCK_THE_CHECKOUT,
          ),
        );
      if (
        options.fence
          .removalTargets()
          .some(
            ({ workspaceId, worktreeId }) =>
              worktreeDataFenceKey(workspaceId, worktreeId) === key,
          )
      )
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message:
            'This worktree is being archived or deleted, so the attachment was not added. Retry after that finishes.',
          details: { fence: 'held' },
          retry: { kind: 'never' },
        });
      if (
        options.cleaned.wasCleaned(key) &&
        !keepsNoWorktreeList(scope.projectId) &&
        !listed(scope)
      )
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message:
            'This worktree no longer exists, so the attachment was not added.',
          retry: { kind: 'never' },
        });
    } catch (error) {
      release();
      throw error;
    }
    return release;
  };
}
