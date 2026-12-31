import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import {
  gatewayDiscoveryFailureStatus,
  gatewayDiscoveryRequest,
  MODEL_GATEWAY_DISCOVERY_MAX_BYTES,
  parseGatewayModelList,
  type AiGatewayConnectionResult,
} from '@canopy/protocol/model-gateway/discovery';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';

declare const __CANOPY_E2E__: boolean | undefined;

function e2eMockOrigin(): string | undefined {
  return typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
    ? process.env.CANOPY_MOCK_LLM_BASE_URL?.trim() || undefined
    : undefined;
}

export interface ModelGatewayProbeInput {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly kind?: AiGatewayKind;
  readonly signal?: AbortSignal;
}

export type ModelGatewayProbe = (
  input: ModelGatewayProbeInput,
) => Promise<AiGatewayConnectionResult>;

export function createModelGatewayProbe(options: {
  readonly userAgent?: string;
  readonly send?: typeof fetch;
}): ModelGatewayProbe {
  const send = options.send ?? globalThis.fetch;
  return async (input) => {
    const baseUrl = normalizeModelGatewayBaseUrl(input.baseUrl);
    if (!baseUrl) return { status: 'invalid_url' };
    const apiKey = input.apiKey.trim();
    if (!apiKey) return { status: 'key_required' };
    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(10_000)])
      : AbortSignal.timeout(10_000);
    try {
      const mock = e2eMockOrigin();
      const discovery = gatewayDiscoveryRequest(baseUrl, apiKey, {
        ...(input.kind && { kind: input.kind }),
        ...(mock && { requestBaseUrl: mock }),
        ...(options.userAgent && { userAgent: options.userAgent }),
      });
      const response = await send(discovery.url, {
        method: 'GET',
        redirect: 'error',
        signal,
        headers: discovery.headers,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return {
          status: gatewayDiscoveryFailureStatus(
            baseUrl,
            input.kind,
            response.status,
            response.headers.get('content-type'),
          ),
        };
      }
      if (
        Number(response.headers.get('content-length')) >
        MODEL_GATEWAY_DISCOVERY_MAX_BYTES
      ) {
        await response.body?.cancel();
        return { status: 'unreachable' };
      }
      const reader = response.body?.getReader();
      if (!reader) return { status: 'unreachable' };
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MODEL_GATEWAY_DISCOVERY_MAX_BYTES) {
            await reader.cancel();
            return { status: 'unreachable' };
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      if (signal.aborted) return { status: 'unreachable' };
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return {
        status: 'connected',
        baseUrl,
        models: parseGatewayModelList(body),
      };
    } catch {
      return { status: 'unreachable' };
    }
  };
}
