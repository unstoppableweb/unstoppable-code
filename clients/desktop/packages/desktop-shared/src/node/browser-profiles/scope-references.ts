import {
  worktreeIdForSavedReference,
  worktreeSavedReferences,
  worktreeStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  browserTaskScopeTuple,
  type BrowserTaskScope,
} from '@canopy/protocol/browser-profiles';

export function savedBrowserTaskScopes(
  scope: BrowserTaskScope,
): readonly BrowserTaskScope[] {
  if (scope.kind !== 'worktree') return [scope];
  const currentId = worktreeIdForSavedReference(
    scope.projectId,
    scope.worktreeId,
  );
  return worktreeSavedReferences(scope.projectId, currentId).map((worktreeId) =>
    worktreeId === scope.worktreeId ? scope : { ...scope, worktreeId },
  );
}

export function browserTaskOwnerKey(scope: BrowserTaskScope): string {
  return scope.kind === 'worktree'
    ? browserTaskScopeTuple({
        ...scope,
        worktreeId: worktreeStorageKey(scope.projectId, scope.worktreeId),
      })
    : browserTaskScopeTuple(scope);
}

export function sameBrowserTaskOwner(
  a: BrowserTaskScope,
  b: BrowserTaskScope,
): boolean {
  return browserTaskOwnerKey(a) === browserTaskOwnerKey(b);
}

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
