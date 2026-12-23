import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import {
  gatewayDiscoveryFailureStatus,
  gatewayDiscoveryRequest,
  MODEL_GATEWAY_DISCOVERY_MAX_BYTES,
  parseGatewayModelList,
  type AiGatewayConnectionResult,
} from '@canopy/protocol/model-gateway/discovery';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';

/**
 * CAN-10597 (G-1): the daemon's copy of Electron main's gateway key probe
 * (`services/model-gateway-probe.ts`), for `core.integration.modelGatewayCredential.save`.
 * One discovery GET to the user's own gateway, the key in its headers, no
 * redirects, a 10 s timeout and the same size cap. The caller checks the
 * account policy, or the device gateway, before it sends the key, and the
 * local-only egress check before any socket.
 */
export interface ModelGatewayProbeInput {
  readonly baseUrl: string;
  readonly apiKey: string;
  /** The preset chosen in setup; a custom Bob URL needs it. */
  readonly kind?: AiGatewayKind;
  readonly signal?: AbortSignal;
  /**
   * `baseUrl` is a stored endpoint (CAN-10670): probed as stored, never
   * normalized again, so its request is the one the URL typed for it sent.
   */
  readonly asStored?: boolean;
}

export type ModelGatewayProbe = (
  input: ModelGatewayProbeInput,
) => Promise<AiGatewayConnectionResult>;

export function createModelGatewayProbe(options: {
  /** IBM Bob's client identity for this build. */
  readonly userAgent?: string;
  readonly send?: typeof fetch;
}): ModelGatewayProbe {
  const send = options.send ?? globalThis.fetch;
  return async (input) => {
    const normalized = normalizeModelGatewayBaseUrl(input.baseUrl);
    if (!normalized) return { status: 'invalid_url' };
    const baseUrl = input.asStored ? input.baseUrl : normalized;
    const apiKey = input.apiKey.trim();
    if (!apiKey) return { status: 'key_required' };
    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(10_000)])
      : AbortSignal.timeout(10_000);
    try {
      const discovery = gatewayDiscoveryRequest(baseUrl, apiKey, {
        ...(input.kind && { kind: input.kind }),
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
      // Content-free: never the key, the URL or the gateway's answer.
      return { status: 'unreachable' };
    }
  };
}
