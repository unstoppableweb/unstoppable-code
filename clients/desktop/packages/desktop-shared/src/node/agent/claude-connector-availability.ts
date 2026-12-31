import type { ClaudeConnectorAvailability } from '@canopy/protocol/remote-control/shell';

export type ClaudeConnectorManagedRoute =
  | 'account_proxy'
  | 'ai_credits'
  | 'organization_gateway';
const DISABLED_SELECTORS = new Set(['', '0', 'false', 'off', 'no']);
const PROVIDER_SELECTORS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
];

const MANAGED_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
];

interface ClaudeLaunchSettingsEvidence {
  settingsEnv?: Readonly<Record<string, unknown>>;
  managedEnv?: Readonly<Record<string, string | undefined>>;
}

export function classifyClaudeConnectorAvailability(
  launchId: string,
  env: Readonly<Record<string, string | undefined>>,
  managedRoute?: ClaudeConnectorManagedRoute,
  apiKeySource?: unknown,
  launchSettings?: ClaudeLaunchSettingsEvidence,
): ClaudeConnectorAvailability {
  const unknown = { launchId, status: 'unknown', cause: 'unknown' } as const;
  const settingsEnv = launchSettings?.settingsEnv ?? {};
  const flagEnv = (key: string): string | undefined => {
    const value = settingsEnv[key];
    return typeof value === 'string' ? value : undefined;
  };
  const knownEnv = (key: string): string | undefined =>
    flagEnv(key) ?? env[key];
  if (
    PROVIDER_SELECTORS.some(
      (key) =>
        !DISABLED_SELECTORS.has((knownEnv(key) ?? '').trim().toLowerCase()),
    )
  )
    return unknown;
  const sdkReportsApiAuth =
    apiKeySource === 'ANTHROPIC_API_KEY' ||
    apiKeySource === 'apiKeyHelper' ||
    apiKeySource === '/login managed key';
  if (sdkReportsApiAuth)
    return { launchId, status: 'suppressed', cause: 'api_auth' };

  if (managedRoute) {
    const selectedEnv = launchSettings?.managedEnv;
    const pinned =
      !launchSettings ||
      (selectedEnv !== undefined &&
        MANAGED_ENV_KEYS.every(
          (key) =>
            flagEnv(key) !== undefined && flagEnv(key) === selectedEnv[key],
        ));
    if (!pinned) {
      if (
        apiKeySource === 'oauth' &&
        !flagEnv('ANTHROPIC_API_KEY')?.trim() &&
        !flagEnv('ANTHROPIC_AUTH_TOKEN')?.trim()
      )
        return { launchId, status: 'eligible', cause: 'native' };
      const launchedSelectedRoute =
        selectedEnv !== undefined &&
        MANAGED_ENV_KEYS.every(
          (key) =>
            env[key] === selectedEnv[key] &&
            (flagEnv(key) === undefined || flagEnv(key) === selectedEnv[key]),
        );
      return launchedSelectedRoute
        ? { ...unknown, launchRoute: managedRoute }
        : unknown;
    }
    return pinned &&
      apiKeySource !== 'oauth' &&
      !knownEnv('ANTHROPIC_API_KEY')?.trim() &&
      knownEnv('ANTHROPIC_AUTH_TOKEN')?.trim() &&
      knownEnv('ANTHROPIC_BASE_URL')?.trim()
      ? { launchId, status: 'suppressed', cause: managedRoute }
      : unknown;
  }

  const authEnv = launchSettings ? flagEnv : knownEnv;
  if (
    authEnv('ANTHROPIC_API_KEY')?.trim() ||
    authEnv('ANTHROPIC_AUTH_TOKEN')?.trim() ||
    authEnv('CLAUDE_CODE_OAUTH_TOKEN')?.trim()
  )
    return { launchId, status: 'suppressed', cause: 'api_auth' };
  if (
    knownEnv('ANTHROPIC_BASE_URL')?.trim() ||
    knownEnv('ANTHROPIC_CUSTOM_HEADERS')?.trim() ||
    knownEnv('CLAUDE_ENV_FILE')?.trim()
  )
    return unknown;
  return apiKeySource === 'oauth'
    ? { launchId, status: 'eligible', cause: 'native' }
    : unknown;
}
