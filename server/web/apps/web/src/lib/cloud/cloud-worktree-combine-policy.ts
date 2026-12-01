// ---------------------------------------------------------------------------
// The deployment switch for starting NEW Add repository combines (Task 5).
// Server-only: the browser never reads the variable.
//
// Default-deny, the same contract as `CLOUD_MULTI_REPO_PROJECTS_ENABLED`:
//
// - only the exact string `true` opens it (unconfigured: closed); missing,
//   empty, padded, upper-case, numeric and every other value is closed;
// - configuration that cannot be read at all (the environment object
//   throws) is closed too (configured-but-unavailable: closed);
// - read on every call, never cached.
//
// It gates only a new operationId. Reading, replaying, retrying and
// cancelling a saved combine, and the sweep that dispatches a saved
// decision, never consult it: closing it never strands a fenced sandbox.
// ---------------------------------------------------------------------------

/** The environment variable that opens new combines. */
export const CLOUD_WORKTREE_COMBINE_ENV = 'CLOUD_WORKTREE_COMBINE_ENABLED';

/** Whether this deployment starts NEW combines. */
export function isCloudWorktreeCombineEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  try {
    return env[CLOUD_WORKTREE_COMBINE_ENV] === 'true';
  } catch {
    return false;
  }
}
