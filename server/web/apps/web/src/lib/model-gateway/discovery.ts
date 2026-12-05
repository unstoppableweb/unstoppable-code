import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import {
  gatewayDiscoveryFailureStatus,
  gatewayDiscoveryRequest,
  MODEL_GATEWAY_DISCOVERY_MAX_BYTES,
  parseGatewayModelList,
  type AiGatewayConnectionResult,
} from '@canopy/protocol/model-gateway/discovery';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import { fetchPublicHttpsResponse } from '@/lib/plugin-marketplaces/public-https-fetch';
import { ibmBobWebUserAgent } from './ibm-bob-client';

/** Transient key: no logging, telemetry, persistence, or response-body error detail. */
export async function discoverPublicGateway(input: {
  baseUrl: string;
  apiKey?: string;
  kind?: AiGatewayKind;
}): Promise<AiGatewayConnectionResult> {
  const baseUrl = normalizeModelGatewayBaseUrl(input.baseUrl);
  if (!baseUrl) return { status: 'invalid_url' };
  if (!input.apiKey) return { status: 'key_required' };
  try {
    const discovery = gatewayDiscoveryRequest(baseUrl, input.apiKey, {
      kind: input.kind,
      userAgent: ibmBobWebUserAgent(),
    });
    const response = await fetchPublicHttpsResponse(
      discovery.url,
      { method: 'GET', headers: discovery.headers },
      { timeoutMs: 10_000, maxBytes: MODEL_GATEWAY_DISCOVERY_MAX_BYTES },
    );
    if (!response.ok)
      return {
        status: gatewayDiscoveryFailureStatus(
          baseUrl,
          input.kind,
          response.status,
          response.headers.get('content-type'),
        ),
      };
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
