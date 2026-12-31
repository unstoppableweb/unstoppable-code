import type {
  AutoModelRoutingRequestV1,
  AutoModelRoutingResponseV1,
} from '@canopy/protocol/model-routing';
import { AutoModelRoutingInProgressError } from './errors';

export const MODEL_ROUTING_CAPABILITY = 'model-routing-v1';
export const MODEL_ROUTING_PATH = '/api/v1/model-routing/resolve';
export const MODEL_ROUTING_TIMEOUT_MS = 3_500;

export interface AutoModelResolution {
  readonly response: AutoModelRoutingResponseV1;
  readonly durableLoss: boolean;
}

export interface AutoModelResolverPorts<
  Credentials extends { readonly capabilities?: readonly string[] },
> {
  readonly enabled: () => boolean;
  readonly onDisabled: (listener: () => void) => () => void;
  readonly credentials: () => Promise<Credentials>;
  readonly post: (
    request: AutoModelRoutingRequestV1,
    credentials: Credentials,
  ) => Promise<AutoModelRoutingResponseV1>;
  readonly inProgress: (
    error: unknown,
  ) => { readonly retryAfterMs?: number } | undefined;
}

function fallback(
  request: AutoModelRoutingRequestV1,
  reason: AutoModelRoutingResponseV1['fallbackReason'],
): AutoModelRoutingResponseV1 {
  return {
    schemaVersion: 1,
    requestId: request.requestId,
    outcome: 'fallback',
    modelId: request.fallbackModelId,
    fallbackReason: reason,
  };
}

export async function resolveAutoModel<
  Credentials extends { readonly capabilities?: readonly string[] },
>(
  request: AutoModelRoutingRequestV1,
  ports: AutoModelResolverPorts<Credentials>,
  signal?: AbortSignal,
): Promise<AutoModelResolution> {
  let rolloutDisabled = !ports.enabled();
  const unsubscribe = ports.onDisabled(() => {
    rolloutDisabled = true;
  });
  const off = (): boolean => rolloutDisabled || !ports.enabled();
  try {
    let credentials: Credentials;
    try {
      credentials = await ports.credentials();
    } catch (error) {
      if (signal?.aborted) throw error;
      return {
        response: fallback(request, off() ? 'policy_blocked' : 'unavailable'),
        durableLoss: true,
      };
    }
    if (!credentials.capabilities?.includes(MODEL_ROUTING_CAPABILITY) && !off())
      return {
        response: fallback(request, 'policy_blocked'),
        durableLoss: true,
      };
    const response = await ports.post(request, credentials);
    signal?.throwIfAborted();
    return {
      response,
      durableLoss: off() || response.fallbackReason === 'policy_blocked',
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    const waits = ports.inProgress(error);
    if (waits)
      throw new AutoModelRoutingInProgressError(waits.retryAfterMs, error);
    return off()
      ? { response: fallback(request, 'policy_blocked'), durableLoss: true }
      : { response: fallback(request, 'unavailable'), durableLoss: false };
  } finally {
    unsubscribe();
  }
}
