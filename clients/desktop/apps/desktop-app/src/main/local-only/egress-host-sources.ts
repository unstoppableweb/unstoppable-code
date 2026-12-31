import { peekProviderNativeAuthAvailability } from '../auth/provider-auth-state';
import { getCanopyCloudBaseUrl } from '../canopy-cloud/config';
import {
  describeGitHubCredential,
  hasResolvedGitHubCredential,
} from '../lib/github-auth';
import {
  getCachedModelGatewayDeviceHosts,
  primeModelGatewayDeviceHosts,
} from '../canopy-runtime/model-gateway-custody-callers';
import {
  type EgressAllowedOrigin,
  egressOriginFromUrl,
  GITHUB_CONNECTED_HOSTS,
  PROVIDER_API_HOSTS,
  registerEgressAllowedHostSource,
  registerEgressAllowedOriginSource,
} from './egress-policy';
import { getModelGatewayEgressOrigins } from './gateway-egress-origin';
import { getNotedMcpEgressHosts } from './mcp-egress-hosts';
import { isEgressGuardedBuild, isSelfHostBuild } from './profile';
import { getNotedRelayEgressOrigins } from './relay-egress-origin';

function cloudServerOrigins(): EgressAllowedOrigin[] {
  let baseUrl: string;
  try {
    baseUrl = getCanopyCloudBaseUrl();
  } catch {
    return [];
  }
  const origin = egressOriginFromUrl(baseUrl);
  return origin ? [origin] : [];
}

function connectedProviderHosts(): string[] {
  const availability = peekProviderNativeAuthAvailability();
  const hosts: string[] = [];
  if (availability.claude === true) hosts.push(...PROVIDER_API_HOSTS.claude);
  if (availability.codex === true) hosts.push(...PROVIDER_API_HOSTS.codex);
  return hosts;
}

let registered = false;

export function registerLocalOnlyEgressHostSources(): void {
  if (registered || !isEgressGuardedBuild()) return;
  registered = true;
  if (isSelfHostBuild()) {
    registerEgressAllowedOriginSource('cloud', cloudServerOrigins, {
      static: true,
    });
    registerEgressAllowedOriginSource('relay', getNotedRelayEgressOrigins);
    registerEgressAllowedOriginSource(
      'model-gateway',
      getModelGatewayEgressOrigins,
    );
  }
  registerEgressAllowedHostSource(
    'ai-gateway',
    getCachedModelGatewayDeviceHosts,
  );
  registerEgressAllowedHostSource('mcp', getNotedMcpEgressHosts);
  registerEgressAllowedHostSource('providers', connectedProviderHosts);
  registerEgressAllowedHostSource('github', () =>
    hasResolvedGitHubCredential() ? GITHUB_CONNECTED_HOSTS : [],
  );
}

export async function primeLocalOnlyEgressHostCaches(): Promise<void> {
  if (!registered) return;
  await Promise.allSettled([
    primeModelGatewayDeviceHosts(),
    describeGitHubCredential(),
  ]);
}
