import { LOCAL_BACKEND_API_BASE, resolveBackendApiBase } from './config';
import { checkBackendApiGatewayIngress } from './gateway-ingress';

export function normalizeHost(hostHeader: string | null): string | null {
  if (!hostHeader) return null;
  return hostHeader.toLowerCase().replace(/:\d+$/, '');
}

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

export function isSharedBackendApiRequest(
  headerSource: Headers,
  host: string | null,
): boolean {
  return (
    checkBackendApiGatewayIngress(headerSource) || isConfiguredBackendHost(host)
  );
}
