import { isClaudeWorkerAccountEnvKey } from '@canopy/core-runtime/node/agent/claude-worker-launch/env';
import { desktopTerminalEnvironmentFor } from '../terminal/worker-terminal';

const LEGACY_WORKER_PROJECT_ID = 'workers';
const LEGACY_WORKER_WORKTREE_ID = 'workers';
const HOME_KEYS = new Set(['HOME', 'USERPROFILE']);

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
    return { profileEnvironment: { CLAUDE_CONFIG_DIR: '<unresolved>' } };
  }
}
