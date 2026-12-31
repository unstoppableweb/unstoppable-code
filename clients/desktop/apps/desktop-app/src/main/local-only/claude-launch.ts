import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type { AgentProviderAuthStatus } from '@canopy/desktop-shared/types';
import { takesMainHostedOffers } from '../canopy-runtime/daemon-chat-main-hosted-offer-wire';
import { getMockLlmOrigin } from '../lib/e2e-mock-control-plane';
import { canInheritLaunchVariables } from '../lib/user-environment-runtime';
import { getEnhancedEnv } from '../pipelines/config-paths';
import { isLocalOnlyBuild } from './profile';

function competingRoute(key: string): boolean {
  return (
    key === 'ANTHROPIC_AUTH_TOKEN' ||
    key === 'ANTHROPIC_CUSTOM_HEADERS' ||
    key === 'ANTHROPIC_UNIX_SOCKET' ||
    key === 'CLAUDE_CODE_OAUTH_TOKEN' ||
    key.startsWith('CLAUDE_CODE_USE_')
  );
}

function mainRunsClaude(): boolean {
  return selectAgentHostRoute() === 'in_process' || takesMainHostedOffers;
}

export function projectLocalClaudeLaunch(
  status: AgentProviderAuthStatus,
): AgentProviderAuthStatus {
  if (
    status.authenticated !== false ||
    status.probeFailed ||
    status.userSuppliedCredential !== undefined ||
    !isLocalOnlyBuild() ||
    !mainRunsClaude() ||
    getMockLlmOrigin() !== null
  )
    return status;

  try {
    const launch = getEnhancedEnv({
      environment: false,
      includeCanopySecrets: false,
    });
    if (
      !launch.ANTHROPIC_API_KEY?.trim() ||
      Object.keys(launch).some(
        (key) => competingRoute(key) && launch[key]?.trim(),
      ) ||
      !canInheritLaunchVariables(
        (key) =>
          key === 'ANTHROPIC_API_KEY' ||
          key === 'ANTHROPIC_BASE_URL' ||
          competingRoute(key),
      )
    )
      return status;
    return { ...status, userSuppliedCredential: true };
  } catch {
    return status;
  }
}
