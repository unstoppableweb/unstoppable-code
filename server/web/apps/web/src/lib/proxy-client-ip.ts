import {
  resolveBrandPathClientIp,
  resolveGatewayPathClientIp,
  safeIsBackendApiGatewayIngress,
} from '@/lib/client-ip';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('proxy-client-ip');

const UNRESOLVED_WARNING_INTERVAL_MS = 60_000;

type Ingress = 'gateway' | 'brand';

interface UnresolvedState {
  count: number;
  lastWarningAt: number | null;
}

const unresolved: Record<Ingress, UnresolvedState> = freshUnresolvedState();

function freshUnresolvedState(): Record<Ingress, UnresolvedState> {
  return {
    gateway: { count: 0, lastWarningAt: null },
    brand: { count: 0, lastWarningAt: null },
  };
}

/**
 * The client IP the proxy forwards to every downstream limiter.
 *
 * A bad `BACKEND_API_GATEWAY_HOSTS` falls back to brand-path resolution through
 * the same {@link safeIsBackendApiGatewayIngress} check every limiter uses. In
 * production builds, an unresolved address on a request that carries
 * `X-Forwarded-For` means the ingress chain no longer matches
 * `CANOPY_TRUSTED_PROXY_HOPS`; a count per ingress kind is logged at most once
 * a minute so topology drift is visible. Requests without the header (probes,
 * in-cluster callers) have no client chain and are not counted.
 */
export function resolveProxyClientIp(
  request: Pick<Request, 'headers'>,
): string | null {
  const ingress: Ingress = safeIsBackendApiGatewayIngress(request.headers)
    ? 'gateway'
    : 'brand';
  const clientIp =
    ingress === 'gateway'
      ? resolveGatewayPathClientIp(request)
      : resolveBrandPathClientIp(request);
  if (
    clientIp === null &&
    process.env.NODE_ENV === 'production' &&
    request.headers.has('x-forwarded-for')
  ) {
    noteUnresolvedClientIp(ingress);
  }
  return clientIp;
}

function noteUnresolvedClientIp(ingress: Ingress): void {
  const state = unresolved[ingress];
  state.count += 1;
  const now = Date.now();
  if (
    state.lastWarningAt !== null &&
    now - state.lastWarningAt < UNRESOLVED_WARNING_INTERVAL_MS
  ) {
    return;
  }
  logger.warn('Client IP unresolved for forwarded requests', {
    ingress,
    unresolvedCount: state.count,
  });
  state.lastWarningAt = now;
  state.count = 0;
}
