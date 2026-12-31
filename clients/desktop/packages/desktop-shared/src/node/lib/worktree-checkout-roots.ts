import {
  LEGACY_WORKTREE_CHECKOUTS_DIR,
  SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR,
  type RecordedWorktreeCheckoutRoot,
} from '@canopy/core-runtime/node/workspace/worktree-checkout-location';

// The checkout root each code workspace's manifest records, for the
// synchronous path helpers of this process (desktop main or the CLI). Every
// manifest read reports here, and so does the first manifest write, so the
// latest report wins: a workspace that reuses a deleted one's id replaces the
// entry when its manifest is first written. An entry point that can derive a
// checkout path before anything in the process has read the workspace's
// manifest (startup recovery, a fresh CLI) loads it first; see
// `isWorkspaceWorktreeCheckoutRootKnown`.
//
// Entries are never evicted, and each process (desktop main, the CLI, the
// daemon's readers) keeps its own. That is safe because a workspace's root
// never changes while the workspace exists: it is written once and kept by
// every writer. An entry can only go stale when a deleted workspace's id is
// reused, and the new workspace's first manifest write or this process's next
// read of it replaces the entry.
const checkoutRoots = new Map<string, string>();

/** Remembers the checkout root a code workspace's manifest records. */
export function rememberWorkspaceWorktreeCheckoutRoot(
  workspaceId: string,
  root: RecordedWorktreeCheckoutRoot | undefined,
): void {
  checkoutRoots.set(workspaceId, root ?? LEGACY_WORKTREE_CHECKOUTS_DIR);
}

/** Whether this process has read or written the workspace's manifest. */
export function isWorkspaceWorktreeCheckoutRootKnown(
  workspaceId: string,
): boolean {
  return checkoutRoots.has(workspaceId);
}

/**
 * The directory name, inside the workspace directory, that holds the
 * workspace's worktree checkouts: `worktrees.noindex` when its manifest
 * records it, otherwise `worktrees`.
 */
export function workspaceWorktreeCheckoutRootName(workspaceId: string): string {
  return checkoutRoots.get(workspaceId) ===
    SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR
    ? SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR
    : LEGACY_WORKTREE_CHECKOUTS_DIR;
}
