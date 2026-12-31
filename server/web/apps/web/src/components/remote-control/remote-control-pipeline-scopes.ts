export function supportsWorktreeExecution(
  scopes: Array<'global' | 'directory' | 'worktree'> | undefined,
): boolean {
  const effectiveScopes = scopes ?? ['directory'];
  return (
    effectiveScopes.includes('directory') ||
    effectiveScopes.includes('worktree')
  );
}
