import { LOCAL_BACKEND_API_BASE, resolveBackendApiBase } from './config';
import { checkBackendApiGatewayIngress } from './gateway-ingress';

export function normalizeHost(hostHeader: string | null): string | null {
  if (!hostHeader) return null;
  return hostHeader.toLowerCase().replace(/:\d+$/, '');
}

/** First `X-Forwarded-Host` (falling back to Host), without a port. */
export function requestHost(headerSource: Headers): string | null {
  const forwardedHost = headerSource
    .get('x-forwarded-host')
    ?.split(',')[0]
    ?.trim();
  return normalizeHost(forwardedHost || headerSource.get('host'));
}

function isConfiguredBackendHost(host: string | null): boolean {
  const backendBase = resolveBackendApiBase();
  return (
    backendBase !== LOCAL_BACKEND_API_BASE &&
    host === new URL(backendBase).hostname.toLowerCase()
  );
}

/**
 * True when the request reached the shared backend API host, which serves
 * every brand, so its Host cannot name one: trusted API gateway ingress (the
 * Host allowlist in `isBackendApiGatewayIngress`, independent of the env
 * switch; staging and production route the browser by the runtime flag) or
 * the env-switched backend host.
 *
 * One predicate for both halves of the contract: `lib/brand.ts` resolves the
 * brand from the requesting page for these requests, and `cors.ts` forces a
 * non-shared cache policy on them. Keep this module free of `brand.ts` and
 * `cors.ts` imports so both can depend on it.
 */
export function isSharedBackendApiRequest(
  headerSource: Headers,
  host: string | null,
): boolean {
  return (
    checkBackendApiGatewayIngress(headerSource) || isConfiguredBackendHost(host)
  );
}
