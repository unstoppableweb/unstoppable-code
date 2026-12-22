import { isClaudeWorkerAccountEnvKey } from '@canopy/core-runtime/node/agent/claude-worker-launch/env';
import { desktopTerminalEnvironmentFor } from '../terminal/worker-terminal';

/** The legacy worker's defaults when a helper names no project/worktree. */
const LEGACY_WORKER_PROJECT_ID = 'workers';
const LEGACY_WORKER_WORKTREE_ID = 'workers';
const HOME_KEYS = new Set(['HOME', 'USERPROFILE']);

/**
 * The workspace terminal environment a legacy Claude helper launch reads its
 * profile from (`CLAUDE_CONFIG_DIR`, `HOME`), for daemon-runner eligibility:
 * CAN-9909 B4 Batch 2 keeps non-default profiles on the legacy path. Uses the
 * same project/worktree defaults the legacy worker service applies, so a
 * workspace-only helper still sees its workspace's profile assignment.
 */
export function helperProfileEnvironment(
  projectId: string | undefined,
  worktreeId: string | undefined,
): {
  readonly profileEnvironment: Readonly<Record<string, string | undefined>>;
} {
  try {
    const env = desktopTerminalEnvironmentFor(
      projectId && projectId.length > 0 ? projectId : LEGACY_WORKER_PROJECT_ID,
      worktreeId && worktreeId.length > 0
        ? worktreeId
        : LEGACY_WORKER_WORKTREE_ID,
    );
    // Every spelling of the keys that pick the Claude account, endpoint, or
    // home folder (Windows env names are case-blind).
    const profileEnvironment: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(env)) {
      if (
        isClaudeWorkerAccountEnvKey(name) ||
        HOME_KEYS.has(name.toUpperCase())
      ) {
        profileEnvironment[name] = value;
      }
    }
    return { profileEnvironment };
  } catch {
    // Unknown profile: fail closed onto the legacy path.
    return { profileEnvironment: { CLAUDE_CONFIG_DIR: '<unresolved>' } };
  }
}
