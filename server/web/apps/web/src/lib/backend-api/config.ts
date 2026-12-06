import { WEB_BRANDS } from '@canopy/brand/web';

export const LOCAL_BACKEND_API_BASE = '/api';

const ENABLED_VALUES = new Set(['1', 'true', 'yes', 'on']);
const LOOPBACK_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '[::1]',
  '::1',
]);

function hostnameWithoutPort(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(0, end + 1);
  }
  if ((host.match(/:/g)?.length ?? 0) > 1) return host;
  return host.replace(/:\d+$/, '');
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostnameWithoutPort(host).toLowerCase());
}

/**
 * The configured `BACKEND_API_URL_PREFIX` (https, no credentials, query or
 * fragment, trailing slashes removed), whatever `BACKEND_API_URL_PREFIX_ENABLED`
 * says; `undefined` when unset or invalid. For callers that must address the
 * gateway path while the switch is off, such as Discord's registered OAuth
 * redirect; everything that follows the switch uses {@link resolveBackendApiBase}.
 */
export function configuredBackendApiBase(): string | undefined {
  const configured = process.env.BACKEND_API_URL_PREFIX?.trim();
  if (!configured) return undefined;

  try {
    const url = new URL(configured);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return undefined;
    }
    return url.href.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

function parentDomain(base: string): string | undefined {
  const labels = new URL(base).hostname.split('.').filter(Boolean);
  if (labels.length < 2) return undefined;
  return `.${labels.slice(-2).join('.')}`;
}

/**
 * Every brand web hostname (`brands/<id>/brand.json` `web.hostnames`), minus
 * loopback hosts. A single deployment serves multiple brand hosts (the brand is
 * resolved per-request from the Host header via `BRAND_BY_HOSTNAME`), so Better
 * Auth must accept and trust every brand host it serves. Otherwise auth on a
 * non-canonical brand host — e.g. one brand's staging host when `BETTER_AUTH_URL`
 * is another brand's host — fails with `INVALID_ORIGIN`. Mirrors the brand-host trust
 * already applied for origin reflection in `request-origin.ts`.
 *
 * Also the source of {@link allowedClientOrigins}, so the CORS echo and the
 * CSRF Origin guard trust exactly the hosts Better Auth already does.
 */
export function brandWebHostnames(): string[] {
  const hosts = new Set<string>();
  for (const brand of WEB_BRANDS) {
    for (const hostname of brand.web.hostnames) {
      const normalized = hostname.trim().toLowerCase();
      if (normalized && !isLoopbackHost(normalized)) hosts.add(normalized);
    }
  }
  return [...hosts];
}

/** Effective backend base. Invalid, disabled, or absent config fails closed. */
export function resolveBackendApiBase(): string {
  const enabled =
    process.env.BACKEND_API_URL_PREFIX_ENABLED?.trim().toLowerCase();
  if (!enabled || !ENABLED_VALUES.has(enabled)) return LOCAL_BACKEND_API_BASE;
  return configuredBackendApiBase() ?? LOCAL_BACKEND_API_BASE;
}

/**
 * Public path Better Auth must advertise for browser and OAuth callbacks.
 *
 * Next still mounts the handler at `/api/auth`; the gateway rewrites the
 * configured public prefix (for example `/agent/auth`) to that internal path.
 * Better Auth nevertheless needs the public path when it constructs provider
 * callback URLs, otherwise an enabled deployment registers `/agent/auth/**`
 * but emits the unreachable `/api/auth/**` URL.
 */
export function backendApiAuthBasePath(): string {
  const base = resolveBackendApiBase();
  return base === LOCAL_BACKEND_API_BASE ? '/api/auth' : authBasePathFor(base);
}

function authBasePathFor(base: string): string {
  return `${new URL(base).pathname.replace(/\/+$/, '')}/auth`;
}

/** Gateway-ingress Better Auth settings from a valid prefix, switch or not. */
export function configuredBackendApiAuth():
  | { origin: string; baseURL: string; basePath: string; cookieDomain?: string }
  | undefined {
  const base = configuredBackendApiBase();
  if (!base) return undefined;
  return {
    origin: new URL(base).origin,
    baseURL: `${base}/auth`,
    basePath: authBasePathFor(base),
    cookieDomain: parentDomain(base),
  };
}

/**
 * Host header values the API gateway presents (`BACKEND_API_GATEWAY_HOSTS`,
 * comma separated), trimmed and lowercased. Ports are kept: a Host matches only
 * an identical entry, so list `host:port` if the gateway sends a port. Empty
 * unless explicitly configured. Throws when an entry names a brand web host,
 * because brand traffic must never be able to select the gateway instance;
 * auth.ts reads this at load, so the misconfiguration fails startup.
 */
export function backendApiGatewayHosts(): string[] {
  const raw = process.env.BACKEND_API_GATEWAY_HOSTS ?? '';
  if (gatewayHostsCache?.raw !== raw) {
    gatewayHostsCache = { raw, parsed: parseGatewayHosts(raw) };
  }
  const { parsed } = gatewayHostsCache;
  if (parsed instanceof Error) throw new Error(parsed.message);
  return parsed;
}

// Keyed on the raw value so a changed env (tests mutate it) re-parses.
let gatewayHostsCache: { raw: string; parsed: string[] | Error } | undefined;

function parseGatewayHosts(raw: string): string[] | Error {
  const hosts = raw
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const brandHosts = new Set(brandWebHostnames());
  const overlap = hosts.find((host) =>
    brandHosts.has(hostnameWithoutPort(host)),
  );
  if (overlap) {
    return new Error(
      `BACKEND_API_GATEWAY_HOSTS must not list brand web host ${overlap}`,
    );
  }
  return hosts;
}

/**
 * True only for an API-gateway request for the public prefix host.
 *
 * The Host allowlist is the security boundary: the gateway preserves its load
 * balancer Host, which the brand CDN (brand hosts only) never presents, and
 * {@link backendApiGatewayHosts} refuses brand hosts. `X-Forwarded-Host` only
 * routes among gateway traffic and must be exactly one value equal to the
 * prefix host; a comma list means another proxy appended to it, so it is not
 * trusted. `X-Forwarded-Prefix` passes the brand CDN untouched and is ignored.
 */
export function isBackendApiGatewayIngress(headers: Headers): boolean {
  const base = configuredBackendApiBase();
  const host = headers.get('host')?.trim().toLowerCase();
  if (!base || !host || !backendApiGatewayHosts().includes(host)) {
    return false;
  }
  const forwardedHost = headers.get('x-forwarded-host');
  if (!forwardedHost || forwardedHost.includes(',')) return false;
  return forwardedHost.trim().toLowerCase() === new URL(base).host;
}

/**
 * Base the browser may be pointed at: the switch's base, or a valid prefix
 * while gateway hosts are configured (the rollout flag then decides per
 * request). CSP and CORS admit it from configuration alone; the proxy reads
 * LaunchDarkly only on the session-move path (bounded, uncached).
 *
 * The prefix is checked before the gateway hosts: without a valid prefix the
 * hosts are inert (auth.ts only validates them then), so a brand-host entry
 * must not make {@link backendApiGatewayHosts} throw on every page render.
 */
export function switchableBackendApiBase(): string | undefined {
  const active = resolveBackendApiBase();
  if (active !== LOCAL_BACKEND_API_BASE) return active;
  const configured = configuredBackendApiBase();
  if (!configured) return undefined;
  return backendApiGatewayHosts().length > 0 ? configured : undefined;
}

/** Full public Better Auth base when split deployment is enabled. */
export function backendApiAuthBaseUrl(): string | undefined {
  const base = resolveBackendApiBase();
  return base === LOCAL_BACKEND_API_BASE ? undefined : `${base}/auth`;
}

/** Parent domain used by Better Auth's cross-subdomain cookies. */
export function backendApiCookieDomain(): string | undefined {
  const base = resolveBackendApiBase();
  if (base === LOCAL_BACKEND_API_BASE) return undefined;
  return parentDomain(base);
}

/**
 * Parent domain retained while the rollout flag is off so middleware can move
 * an existing domain-scoped session back to a host-only cookie on rollback.
 */
export function configuredBackendApiCookieDomain(): string | undefined {
  const base = configuredBackendApiBase();
  return base ? parentDomain(base) : undefined;
}

/** True when `host` (port allowed) is the cookie domain or one of its subdomains. */
export function isHostUnderCookieDomain(
  host: string | null,
  cookieDomain: string,
): boolean {
  if (!host) return false;
  const hostname = hostnameWithoutPort(host.trim().toLowerCase());
  const domain = cookieDomain.replace(/^\./, '').toLowerCase();
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

/** Exact browser origins accepted by CORS and the CSRF Origin guard. */
export function allowedClientOrigins(): string[] {
  const origins = new Set(
    brandWebHostnames().map((hostname) => `https://${hostname}`),
  );
  const betterAuthUrl = process.env.BETTER_AUTH_URL;
  if (betterAuthUrl) {
    try {
      origins.add(new URL(betterAuthUrl).origin);
    } catch {
      // Optional malformed setup values do not widen the allowlist.
    }
  }
  return [...origins];
}
