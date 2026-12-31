import {
  LEGACY_WORKTREE_CHECKOUTS_DIR,
  SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR,
  type RecordedWorktreeCheckoutRoot,
} from '@canopy/core-runtime/node/workspace/worktree-checkout-location';

const checkoutRoots = new Map<string, string>();

export function rememberWorkspaceWorktreeCheckoutRoot(
  workspaceId: string,
  root: RecordedWorktreeCheckoutRoot | undefined,
): void {
  checkoutRoots.set(workspaceId, root ?? LEGACY_WORKTREE_CHECKOUTS_DIR);
}

export function isWorkspaceWorktreeCheckoutRootKnown(
  workspaceId: string,
): boolean {
  return checkoutRoots.has(workspaceId);
}

export function workspaceWorktreeCheckoutRootName(workspaceId: string): string {
  return checkoutRoots.get(workspaceId) ===
    SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR
    ? SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR
    : LEGACY_WORKTREE_CHECKOUTS_DIR;
}
