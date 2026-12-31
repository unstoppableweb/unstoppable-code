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

export function resolveBackendApiBase(): string {
  const enabled =
    process.env.BACKEND_API_URL_PREFIX_ENABLED?.trim().toLowerCase();
  if (!enabled || !ENABLED_VALUES.has(enabled)) return LOCAL_BACKEND_API_BASE;
  return configuredBackendApiBase() ?? LOCAL_BACKEND_API_BASE;
}

export function backendApiAuthBasePath(): string {
  const base = resolveBackendApiBase();
  return base === LOCAL_BACKEND_API_BASE ? '/api/auth' : authBasePathFor(base);
}

function authBasePathFor(base: string): string {
  return `${new URL(base).pathname.replace(/\/+$/, '')}/auth`;
}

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

export function backendApiGatewayHosts(): string[] {
  const raw = process.env.BACKEND_API_GATEWAY_HOSTS ?? '';
  if (gatewayHostsCache?.raw !== raw) {
    gatewayHostsCache = { raw, parsed: parseGatewayHosts(raw) };
  }
  const { parsed } = gatewayHostsCache;
  if (parsed instanceof Error) throw new Error(parsed.message);
  return parsed;
}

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

export function switchableBackendApiBase(): string | undefined {
  const active = resolveBackendApiBase();
  if (active !== LOCAL_BACKEND_API_BASE) return active;
  const configured = configuredBackendApiBase();
  if (!configured) return undefined;
  return backendApiGatewayHosts().length > 0 ? configured : undefined;
}

export function backendApiAuthBaseUrl(): string | undefined {
  const base = resolveBackendApiBase();
  return base === LOCAL_BACKEND_API_BASE ? undefined : `${base}/auth`;
}

export function backendApiCookieDomain(): string | undefined {
  const base = resolveBackendApiBase();
  if (base === LOCAL_BACKEND_API_BASE) return undefined;
  return parentDomain(base);
}

export function configuredBackendApiCookieDomain(): string | undefined {
  const base = configuredBackendApiBase();
  return base ? parentDomain(base) : undefined;
}

export function isHostUnderCookieDomain(
  host: string | null,
  cookieDomain: string,
): boolean {
  if (!host) return false;
  const hostname = hostnameWithoutPort(host.trim().toLowerCase());
  const domain = cookieDomain.replace(/^\./, '').toLowerCase();
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function allowedClientOrigins(): string[] {
  const origins = new Set(
    brandWebHostnames().map((hostname) => `https://${hostname}`),
  );
  const betterAuthUrl = process.env.BETTER_AUTH_URL;
  if (betterAuthUrl) {
    try {
      origins.add(new URL(betterAuthUrl).origin);
    } catch {}
  }
  return [...origins];
}
