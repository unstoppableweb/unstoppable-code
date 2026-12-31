import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { getCurrentBranch } from './git';

export type CheckoutBranch =
  | { kind: 'branch'; name: string }
  | { kind: 'detached' }
  | { kind: 'unavailable' };

/**
 * The checkout's branch moved away from the one the user or agent confirmed
 * for removal. Nothing was removed; the caller confirms again.
 */
export class WorktreeBranchChangedError extends Error {
  readonly code = 'external.worktree_branch_changed';

  constructor(
    readonly confirmedBranchName: string,
    readonly currentBranchName: string | null,
    readonly repoId?: string,
  ) {
    super(
      repoId
        ? `Cannot safely archive the worktree because repository ${repoId} no longer matches confirmed branch "${confirmedBranchName}".`
        : `Cannot safely archive the worktree because its branch changed after deletion was confirmed for "${confirmedBranchName}".`,
    );
    this.name = 'WorktreeBranchChangedError';
    classifyError(this, this.code);
  }
}

/** Reads the branch git has checked out; a missing checkout is unavailable. */
export async function readCheckoutBranch(
  checkoutPath: string,
): Promise<CheckoutBranch> {
  // Without its own .git, git would answer for an enclosing repository.
  try {
    await access(join(checkoutPath, '.git'));
  } catch {
    return { kind: 'unavailable' };
  }
  try {
    const branch = await getCurrentBranch(checkoutPath);
    if (branch === 'HEAD') return { kind: 'detached' };
    return branch ? { kind: 'branch', name: branch } : { kind: 'unavailable' };
  } catch {
    return { kind: 'unavailable' };
  }
}

/** Refuses when git shows a branch other than the confirmed one. */
export function assertConfirmedBranch(
  confirmedBranchName: string | null,
  observed: CheckoutBranch,
  repoId?: string,
): void {
  if (!confirmedBranchName || observed.kind === 'unavailable') return;
  if (observed.kind === 'detached')
    throw new WorktreeBranchChangedError(confirmedBranchName, null, repoId);
  if (observed.name !== confirmedBranchName)
    throw new WorktreeBranchChangedError(
      confirmedBranchName,
      observed.name,
      repoId,
    );
}
