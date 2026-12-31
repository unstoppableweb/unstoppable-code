import {
  worktreeIdForSavedReference,
  worktreeSavedReferences,
  worktreeStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  browserTaskScopeTuple,
  type BrowserTaskScope,
} from '@canopy/protocol/browser-profiles';

/**
 * Saved browser task scopes (docs/planning/2026-10-25-worktree-uuid-identity).
 * A worktree scope saved before phase 06 names the worktree by its ID of that
 * time, which phase 06 keeps as the row's storage key. Records keep their
 * saved scope; lookups probe every saved form, and comparisons match a saved
 * and a current scope of one worktree through its storage key. Work-entry
 * scopes are never aliased. Today every storage key equals the ID.
 */

/**
 * Every scope a saved record may hold for this owner, current first, whether
 * `scope` is saved or current.
 */
export function savedBrowserTaskScopes(
  scope: BrowserTaskScope,
): readonly BrowserTaskScope[] {
  if (scope.kind !== 'worktree') return [scope];
  const currentId = worktreeIdForSavedReference(
    scope.projectId,
    scope.worktreeId,
  );
  return worktreeSavedReferences(scope.projectId, currentId).map(
    (worktreeId) =>
      worktreeId === scope.worktreeId ? scope : { ...scope, worktreeId },
  );
}

/** One owner's identity for comparisons: a worktree scope by its storage key. */
export function browserTaskOwnerKey(scope: BrowserTaskScope): string {
  return scope.kind === 'worktree'
    ? browserTaskScopeTuple({
        ...scope,
        worktreeId: worktreeStorageKey(scope.projectId, scope.worktreeId),
      })
    : browserTaskScopeTuple(scope);
}

/** Whether two scopes, saved or current, name the same owner. */
export function sameBrowserTaskOwner(
  a: BrowserTaskScope,
  b: BrowserTaskScope,
): boolean {
  return browserTaskOwnerKey(a) === browserTaskOwnerKey(b);
}

/** The current-ID view of a saved scope; only `worktreeId` changes. */
export function currentBrowserTaskScope(
  scope: BrowserTaskScope,
): BrowserTaskScope {
  if (scope.kind !== 'worktree') return scope;
  const worktreeId = worktreeIdForSavedReference(
    scope.projectId,
    scope.worktreeId,
  );
  return worktreeId === scope.worktreeId ? scope : { ...scope, worktreeId };
}
