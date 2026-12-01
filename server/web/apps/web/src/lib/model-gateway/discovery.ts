import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import {
  gatewayDiscoveryHeaders,
  MODEL_GATEWAY_DISCOVERY_MAX_BYTES,
  parseGatewayModelList,
  type AiGatewayConnectionResult,
} from '@canopy/protocol/model-gateway/discovery';
import { fetchPublicHttpsResponse } from '@/lib/plugin-marketplaces/public-https-fetch';

/** Transient key: no logging, telemetry, persistence, or response-body error detail. */
export async function discoverPublicGateway(input: {
  baseUrl: string;
  apiKey?: string;
}): Promise<AiGatewayConnectionResult> {
  const baseUrl = normalizeModelGatewayBaseUrl(input.baseUrl);
  if (!baseUrl) return { status: 'invalid_url' };
  if (!input.apiKey) return { status: 'key_required' };
  try {
    const response = await fetchPublicHttpsResponse(
      `${baseUrl}/v1/models`,
      {
        method: 'GET',
        headers: gatewayDiscoveryHeaders(baseUrl, input.apiKey),
      },
      { timeoutMs: 10_000, maxBytes: MODEL_GATEWAY_DISCOVERY_MAX_BYTES },
    );
    if (response.status === 401 || response.status === 403)
      return { status: 'unauthorized' };
    if (!response.ok) return { status: 'unreachable' };
    const body: unknown = await response.json();
    return {
      status: 'connected',
      baseUrl,
      models: parseGatewayModelList(body),
    };
  } catch {
    return { status: 'unreachable' };
  }
}
