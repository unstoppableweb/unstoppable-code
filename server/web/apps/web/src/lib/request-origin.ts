import { headers } from 'next/headers';
import { BRAND_BY_HOSTNAME } from '@canopy/brand/web';
import { allowsUnknownHostDefault } from '@/lib/config/env';

const LOCAL_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '[::1]',
  '::1',
]);
const ALLOWED_PROTOCOLS = new Set(['http', 'https']);

function firstHeaderValue(value: string | null): string | null {
  const first = value?.split(',')[0]?.trim();
  return first ? first : null;
}

function hostnameWithoutPort(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(0, end + 1);
  }
  if ((host.match(/:/g)?.length ?? 0) > 1) {
    return host;
  }
  return host.replace(/:\d+$/, '');
}

function bracketBareIpv6(host: string): string {
  if (!host.startsWith('[') && (host.match(/:/g)?.length ?? 0) > 1) {
    return `[${host}]`;
  }
  return host;
}

function isLocalHost(host: string): boolean {
  return LOCAL_HOSTNAMES.has(hostnameWithoutPort(host).toLowerCase());
}

function normalizeForwardedProtocol(protocol: string | null): string | null {
  if (!protocol) {
    return null;
  }
  const normalized = protocol.toLowerCase().replace(/:$/, '');
  return ALLOWED_PROTOCOLS.has(normalized) ? normalized : null;
}

function isValidHostAuthority(host: string): boolean {
  try {
    const url = new URL(`http://${bracketBareIpv6(host)}`);
    return (
      url.username === '' &&
      url.password === '' &&
      url.pathname === '/' &&
      url.search === '' &&
      url.hash === ''
    );
  } catch {
    return false;
  }
}

function allowsUntrustedHost(): boolean {
  return allowsUnknownHostDefault();
}

function configuredPublicHostname(): string | null {
  const configured = process.env.BETTER_AUTH_URL;
  if (!configured) {
    return null;
  }
  try {
    return new URL(configured).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isTrustedHost(host: string): boolean {
  if (isLocalHost(host)) {
    return true;
  }
  const hostname = hostnameWithoutPort(host).toLowerCase();
  if (BRAND_BY_HOSTNAME.has(hostname)) {
    return true;
  }
  return configuredPublicHostname() === hostname;
}

export function resolveTrustedOrigin(candidate: string): string | null {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol.replace(/:$/, ''))) {
    return null;
  }
  const host = url.host;
  if (!isValidHostAuthority(host)) {
    return null;
  }
  if (!isTrustedHost(host) && !allowsUntrustedHost()) {
    return null;
  }
  return url.origin;
}

function trustedFallbackOrigin(): URL {
  const configured = process.env.BETTER_AUTH_URL;
  if (configured) {
    try {
      return new URL(new URL(configured).origin);
    } catch {}
  }
  return new URL('http://localhost:3000');
}

function resolveOriginFromHeaders(get: (name: string) => string | null): URL {
  const host =
    firstHeaderValue(get('x-forwarded-host')) ??
    firstHeaderValue(get('host')) ??
    'localhost:3000';
  if (!isValidHostAuthority(host)) {
    return trustedFallbackOrigin();
  }
  if (!isTrustedHost(host) && !allowsUntrustedHost()) {
    return trustedFallbackOrigin();
  }

  const forwardedProto = normalizeForwardedProtocol(
    firstHeaderValue(get('x-forwarded-proto')),
  );
  const protocol = forwardedProto ?? (isLocalHost(host) ? 'http' : 'https');
  return new URL(`${protocol}://${bracketBareIpv6(host)}`);
}

export function hasAllowedRequestHost(
  request: Pick<Request, 'headers'>,
): boolean {
  const host = getRawRequestHostFromHeaders(request);
  return host !== null && (isTrustedHost(host) || allowsUntrustedHost());
}

export async function getRequestOrigin(): Promise<URL> {
  const requestHeaders = await headers();
  return resolveOriginFromHeaders((name) => requestHeaders.get(name));
}

export function getRequestOriginFromHeaders(
  request: Pick<Request, 'headers'>,
): URL {
  return resolveOriginFromHeaders((name) => request.headers.get(name));
}

export function getRawRequestHostFromHeaders(
  request: Pick<Request, 'headers'>,
): string | null {
  const host =
    firstHeaderValue(request.headers.get('x-forwarded-host')) ??
    firstHeaderValue(request.headers.get('host'));
  if (!host || !isValidHostAuthority(host)) {
    return null;
  }
  return host.toLowerCase();
}
