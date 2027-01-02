import { getEnhancedEnv } from '../pipelines/config-paths';
import { DISABLED_FLAG_VALUES } from './claude-shell-login';

const USER_SUPPLIED_PROVIDER_CREDENTIAL_KEYS: Readonly<
  Record<'claude' | 'codex', readonly string[]>
> = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  codex: ['OPENAI_API_KEY'],
};

const USER_SUPPLIED_PROVIDER_REDIRECT_FLAGS: Readonly<
  Record<'claude' | 'codex', readonly string[]>
> = {
  claude: ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'],
  codex: [],
};

export function holdsClaudeSignInToken(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return (env.CLAUDE_CODE_OAUTH_TOKEN ?? '').trim() !== '';
}

export function hasUserSuppliedProviderCredential(
  provider: 'claude' | 'codex',
  workspaceId?: string,
  runtime: 'agent' | 'pipeline' = 'agent',
): boolean {
  try {
    const env = getEnhancedEnv({
      environment: {
        runtime,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
      },
    });
    const hasCredential = USER_SUPPLIED_PROVIDER_CREDENTIAL_KEYS[provider].some(
      (key) => (env[key] ?? '').trim().length > 0,
    );
    if (hasCredential) {
      return true;
    }
    return USER_SUPPLIED_PROVIDER_REDIRECT_FLAGS[provider].some((key) => {
      const value = (env[key] ?? '').trim().toLowerCase();
      return value.length > 0 && !DISABLED_FLAG_VALUES.has(value);
    });
  } catch {
    return false;
  }
}
