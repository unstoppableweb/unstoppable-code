/**
 * Whether a pipeline can run in a Portal task's worktree: the New Task picker
 * and the Plans card's dispatch dialog list only those (CAN-3019).
 */
export function supportsWorktreeExecution(
  scopes: Array<'global' | 'directory' | 'worktree'> | undefined,
): boolean {
  const effectiveScopes = scopes ?? ['directory'];
  return (
    effectiveScopes.includes('directory') ||
    effectiveScopes.includes('worktree')
  );
}
