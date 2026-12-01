// ---------------------------------------------------------------------------
// The deployment switch for NEW multi-repository cloud projects (REG-3023).
// Server-only: the browser never reads the variable.
//
// `CLOUD_MULTI_REPO_PROJECTS_ENABLED` is separate from the Cloud Git gate
// (`isCloudGitEnabled`), which still has to agree: a project with `repos[]` in its
// canopy.json needs BOTH. It is consulted only when the manifest is read at
// project creation. Closed, a manifest with `repos[]` keeps today's
// `cloud-repository-multi-repo-unsupported` refusal. Existing projects, reads,
// and execution on an already-created project do not consult it.
//
// Fail-closed contract (the same shape as `CLOUD_WORKTREE_CREATION_ENABLED`):
//
// - only the exact string `true` opens it. Missing, empty, padded, upper-case
//   (`TRUE`), numeric (`1`) and every other value is closed;
// - configuration that cannot be read at all (the environment object throws)
//   is closed too: a switch that cannot be proven open is not open;
// - read on every call and never cached, so the value the process was started
//   with is always the one that applies.
//
// Staging and production opt in explicitly; local defaults and tests stay
// closed unless they opt in.
// ---------------------------------------------------------------------------

/** The environment variable that opens multi-repository project creation. */
export const CLOUD_MULTI_REPO_PROJECTS_ENV =
  'CLOUD_MULTI_REPO_PROJECTS_ENABLED';

/**
 * Whether this deployment accepts NEW multi-repository projects. `env`
 * defaults to the live process environment; it is a parameter so the
 * unavailable-configuration case can be exercised.
 */
export function isCloudMultiRepoProjectCreationEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  try {
    return env[CLOUD_MULTI_REPO_PROJECTS_ENV] === 'true';
  } catch {
    return false;
  }
}
