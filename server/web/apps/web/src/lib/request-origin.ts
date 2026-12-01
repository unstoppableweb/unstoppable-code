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

/**
 * Strips a trailing `:port` from a host authority while preserving IPv6
 * literals. Bracketed IPv6 (`[::1]:3000`) keeps the bracketed hostname; bare
 * IPv6 literals (`::1`) contain multiple colons, carry no port, and are
 * returned untouched. Everything else is treated as `hostname[:port]`.
 */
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

/**
 * A bare IPv6 literal (multiple colons, not already bracketed) must be wrapped
 * in brackets to form a valid URL authority. Bare IPv6 carries no port.
 */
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

/**
 * Whether an unknown host may be reflected back instead of resolving to the
 * canonical origin. Mirrors `canUseUnknownHostDefault()` in {@link ./brand}: the
 * web app already serves the default brand for unknown hosts in development and
 * 404s them in production, so redirect/origin trust follows the same policy.
 */
function allowsUntrustedHost(): boolean {
  return allowsUnknownHostDefault();
}

/** Hostname (no port) of the configured public origin, if any. */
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

/**
 * A host is trusted for origin reflection when it is a loopback host, an exact
 * brand hostname (`brands/<id>/brand.json` `web.hostnames`), or the configured
 * public origin host (`BETTER_AUTH_URL`). Everything else is treated as
 * attacker-supplied and resolves to the canonical origin instead.
 */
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

/**
 * Validates an arbitrary origin string (e.g. one carried through a signed state
 * token) against the same trust rules as {@link resolveOriginFromHeaders}, and
 * returns the normalized `origin` when the host is a known brand host, the
 * configured public origin, or a loopback host, else `null`.
 *
 * Sharing {@link isTrustedHost} keeps trust rules in one place at both issue
 * time (when an origin is recorded) and read time (when it is reflected in a
 * redirect), preventing an open redirect to an attacker-supplied host. Follows
 * the same unknown-host policy as brand resolution, so unknown hosts still
 * resolve in development/preview and only untrusted hosts in production are
 * rejected.
 */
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

/**
 * The known-good origin used when the request host cannot be trusted. Prefers
 * the configured `BETTER_AUTH_URL` (the deployment's canonical public origin and
 * the same base Better Auth uses) and falls back to the local dev origin.
 */
function trustedFallbackOrigin(): URL {
  const configured = process.env.BETTER_AUTH_URL;
  if (configured) {
    try {
      return new URL(new URL(configured).origin);
    } catch {
      // Malformed BETTER_AUTH_URL: fall through to the local dev origin.
    }
  }
  return new URL('http://localhost:3000');
}

/**
 * Resolves the public origin URL for the current request from proxy headers.
 *
 * Prefers `x-forwarded-*` (set by the deployment proxy) and falls back to the raw
 * `host` header. Localhost defaults to `http`; everything else defaults to
 * `https` unless the proxy explicitly forwarded `http` or `https`.
 *
 * This is shared by request metadata and auth redirects. Rather than blindly
 * trusting forwarded headers, the resolved host is validated against the known
 * brand host allowlist ({@link isTrustedHost}); an untrusted host resolves to
 * the canonical origin ({@link trustedFallbackOrigin}) so a spoofed
 * `x-forwarded-host` can never steer an auth redirect off-origin. Enforcement
 * follows the same unknown-host policy as brand resolution, so unknown hosts are
 * still reflected in development/preview and only blocked in production.
 * Malformed host authorities and unsupported protocols likewise fall back to the
 * canonical origin instead of producing attacker-controlled or unusable URLs.
 */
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

/**
 * Returns whether the request's effective public host can be used directly.
 * Unlike origin resolution, this does not replace an untrusted host with the
 * canonical origin, so authorization checks can reject host-header spoofing.
 */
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

/**
 * Synchronous origin resolution for Next.js middleware, which exposes
 * `request.headers` directly (no `await headers()`). Mirrors
 * {@link getRequestOrigin} so post-auth and middleware redirects share one
 * source of truth for the public origin and never leak the internal bind host.
 */
export function getRequestOriginFromHeaders(
  request: Pick<Request, 'headers'>,
): URL {
  return resolveOriginFromHeaders((name) => request.headers.get(name));
}

/**
 * The RAW forwarded host authority for the request (`x-forwarded-host`, else
 * `host`), lowercased and untrusted — or `null` when neither header is present
 * or the value is not a valid host authority.
 *
 * Deliberately NOT the resolved origin host. {@link getRequestOriginFromHeaders}
 * maps an *untrusted* host onto {@link trustedFallbackOrigin} (the
 * `BETTER_AUTH_URL` origin), which is itself one of Canopy's canonical public
 * hosts. Any caller that needs "is the client actually asking for host X" —
 * rather than "which origin should I build redirects against" — must use this
 * instead, or an unknown/spoofed host silently reads back as the canonical one.
 *
 * Callers must treat the result as attacker-controlled and only ever compare it
 * against a closed allowlist. It must never be interpolated into a redirect
 * target.
 */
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
