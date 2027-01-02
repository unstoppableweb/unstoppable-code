import { claudeFolderInMovedHome } from '@canopy/core-platform/claude-place';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { getEnhancedEnv } from '../pipelines/config-paths';
import { markProviderQuotaReached } from './ai-credits-quota-state';
import { sharesClaudeFolder } from './claude-shell-login';

function claudeFolderOfTurns(
  workspaceId: string,
  runtime: 'agent' | 'pipeline',
): string | undefined {
  if (workspaceId === PIPELINE_EDITOR_PROJECT_ID) return undefined;
  const env = getEnhancedEnv({ environment: { runtime, workspaceId } });
  return env.CLAUDE_CONFIG_DIR?.trim()
    ? env.CLAUDE_CONFIG_DIR
    : claudeFolderInMovedHome(env);
}

export function limitIsOfAnotherLogin(
  provider: string,
  workspaceId: string | undefined,
  runtime: 'agent' | 'pipeline' = 'agent',
): boolean {
  if (provider !== 'claude' || workspaceId === undefined) return false;
  try {
    return !sharesClaudeFolder(
      claudeFolderOfTurns(workspaceId, runtime),
      process.env.CLAUDE_CONFIG_DIR,
    );
  } catch {
    return false;
  }
}

export function markLimitReachedIn(
  workspaceId: string | undefined,
  runtime: 'agent' | 'pipeline',
  ...limit: Parameters<typeof markProviderQuotaReached>
): Promise<void> {
  return limitIsOfAnotherLogin(limit[0], workspaceId, runtime)
    ? Promise.resolve()
    : markProviderQuotaReached(...limit);
}
