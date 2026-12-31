import {
  HELPER_ON_DEVICE_UNAVAILABLE_REASON,
  type HelperRouteLease,
} from '@canopy/core-runtime/node/agent/helpers';

/*
 * Helper availability for on-device-only work (bot memory): the resolved
 * route must be a local Ollama model reached on the loopback address, with
 * no gateway, AI Credits or account-proxy routing, and Ollama must report it
 * as a local model rather than a cloud one.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ollamaBaseUrl(route: HelperRouteLease): string | undefined {
  if (route.harness !== 'codex') return route.envOverride?.ANTHROPIC_BASE_URL;
  const { model_provider: providerId, model_providers: providers } =
    route.codexConfig ?? {};
  if (typeof providerId !== 'string' || !isRecord(providers)) return undefined;
  const provider = providers[providerId];
  return isRecord(provider) && typeof provider.base_url === 'string'
    ? provider.base_url
    : undefined;
}

export async function assertOnDeviceHelperRoute(
  route: HelperRouteLease,
  signal: AbortSignal,
): Promise<void> {
  const model = route.sdkModel;
  const base = ollamaBaseUrl(route);
  if (
    route.providerType !== 'ollama' ||
    route.source !== 'ollama' ||
    route.aiCreditsRouted ||
    route.modelGatewayRouted ||
    route.accountProxyRouted ||
    !base ||
    !model ||
    /(?:-cloud|:cloud)(?::|$)/iu.test(model)
  ) {
    throw new Error(HELPER_ON_DEVICE_UNAVAILABLE_REASON);
  }
  const endpoint = new URL('/api/show', base);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1') {
    throw new Error(HELPER_ON_DEVICE_UNAVAILABLE_REASON);
  }
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  });
  const metadata: unknown = response.ok ? await response.json() : null;
  if (
    !isRecord(metadata) ||
    !isRecord(metadata.model_info) ||
    'remote_host' in metadata ||
    'remote_model' in metadata
  ) {
    throw new Error(HELPER_ON_DEVICE_UNAVAILABLE_REASON);
  }
}
