// ---------------------------------------------------------------------------
// The deployment readiness switch for NEW cloud worktrees (REG-3022 A8).
// Server-only: the browser never reads the variable. The server projects the
// answer as a boolean (`worktreeCreationAvailable` on the chat page).
//
// `CLOUD_WORKTREE_CREATION_ENABLED` is separate from the Cloud Git gate
// (`isCloudGitEnabled`): that gate also opens REG-3021 repository projects, so
// it cannot say that worktree execution (provisioning, routing and admission
// across every pod) is deployed. A new worktree needs BOTH; a replay of an
// already-admitted id, a read, a metadata edit, a retry, and execution and
// billing on an existing READY worktree consult neither. Archive, restore,
// delete, purge and recovery do not consult it either: do not consult it there.
//
// Fail-closed contract (the same shape as the other optional deployment
// capabilities, `WORKSPACE_FILES_ENABLED`):
//
// - only the exact string `true` opens it. Missing, empty, padded, upper-case
//   (`TRUE`), numeric (`1`) and every other value is closed;
// - configuration that cannot be read at all (the environment object throws)
//   is closed too: a switch that cannot be proven open is not open;
// - read on every call and never cached, so the value the process was started
//   with is always the one that applies.
//
// Production leaves it unset (closed) until the release evidence is complete;
// tests opt in explicitly.
// ---------------------------------------------------------------------------

/** The environment variable that opens new worktree creation. */
export const CLOUD_WORKTREE_CREATION_ENV = 'CLOUD_WORKTREE_CREATION_ENABLED';

/**
 * Whether this deployment accepts NEW worktrees. `env` defaults to the live
 * process environment; it is a parameter so the unavailable-configuration
 * case can be exercised.
 */
export function isCloudWorktreeCreationReady(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  try {
    return env[CLOUD_WORKTREE_CREATION_ENV] === 'true';
  } catch {
    return false;
  }
}
