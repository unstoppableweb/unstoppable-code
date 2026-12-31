import {
  worktreeFenceKey,
  worktreeFenceKeySync,
  type WorktreeRootLookupSync,
} from '@canopy/core-runtime/node';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import {
  setSplitLockKeyResolver,
  type SplitLockKeyResolver,
} from './split-lock-service';

export function splitLockKeyResolverFor(
  lookup: WorktreeRootLookupSync,
): SplitLockKeyResolver {
  return {
    key: (workspaceId, worktreeId) =>
      worktreeFenceKey(workspaceId, worktreeId, lookup),
    keySync: (workspaceId, worktreeId) =>
      worktreeFenceKeySync(workspaceId, worktreeId, lookup),
  };
}

function desktopWorktreeRoot(
  workspaceId: string,
  worktreeId: string,
): string | undefined {
  try {
    return resolveWorktreeCwd(workspaceId, worktreeId);
  } catch {
    return undefined;
  }
}

export function installSplitLockKeyResolver(): () => void {
  return setSplitLockKeyResolver(splitLockKeyResolverFor(desktopWorktreeRoot));
}
