import { WEB_BRANDS } from '@canopy/brand/web';
import {
  parseDiscoveredPublicHttpsUrl,
  type OAuthFetch,
} from '@canopy/mcp-oauth-core';
import {
  fetchPublicHttpsResponse,
  fetchPublicHttpsStream,
  type PublicHttpsRequestInit,
} from '@/lib/plugin-marketplaces/public-https-fetch';

const LOCAL_UPSTREAM_HOSTS = new Set(['127.0.0.1', 'localhost']);

/**
 * Test-only loopback upstream seam, gated like the account-connections flag
 * override: the cloud E2E harness can only serve MCP upstreams on loopback
 * HTTP, which the public-HTTPS pinning below rightly refuses. The NODE_ENV gate
 * keeps a stray env pair from opening loopback in a deployed environment.
 */
function isLocalUpstreamAllowed(): boolean {
  return (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    process.env.CANOPY_PORTAL_E2E_MCP_ALLOW_LOCAL_UPSTREAM === '1'
  );
}

function allowedLocalUpstream(url: string): URL | null {
  if (!isLocalUpstreamAllowed()) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return parsed.protocol === 'http:' &&
    LOCAL_UPSTREAM_HOSTS.has(parsed.hostname) &&
    parsed.port !== '' &&
    !parsed.username &&
    !parsed.password
    ? parsed
    : null;
}

/**
 * Whether a URL is on a loopback HTTP origin the E2E harness may use where
 * OAuth otherwise takes only public HTTPS, such as the web server's own
 * origin as a client metadata document's host.
 */
export function isE2eLoopbackUrl(url: string): boolean {
  return allowedLocalUpstream(url) !== null;
}

/**
 * The cloud E2E harness's mock OAuth server, `https://p<port>.mcp-e2e.example`.
 * OAuth discovery only follows public HTTPS origins, which loopback never is,
 * so the mock answers under this name and the same override sends it to
 * loopback port `<port>` over HTTP. `.example` is reserved (RFC 2606) and never
 * resolves, so without the override the name reaches nothing. The literal
 * `NODE_ENV` test wraps the whole body, host pattern included, so a
 * production build strips it without inlining `isLocalUpstreamAllowed`
 * (CAN-8179).
 */
function mappedE2eOAuthUpstream(url: string): URL | null {
  if (process.env.NODE_ENV !== 'production' && isLocalUpstreamAllowed()) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const port = /^p([1-9]\d{0,4})\.mcp-e2e\.example$/.exec(
      parsed.hostname,
    )?.[1];
    if (
      port === undefined ||
      Number(port) > 65_535 ||
      parsed.protocol !== 'https:' ||
      parsed.port !== '' ||
      parsed.username ||
      parsed.password
    )
      return null;
    return new URL(
      `${parsed.pathname}${parsed.search}`,
      `http://127.0.0.1:${port}`,
    );
  }
  return null;
}

/** Where an upstream request goes directly instead of the pinned transport. */
function localUpstreamTarget(url: string): URL | null {
  return allowedLocalUpstream(url) ?? mappedE2eOAuthUpstream(url);
}

function fetchLocalUpstream(
  url: URL,
  init: PublicHttpsRequestInit,
  signal: AbortSignal,
): Promise<Response> {
  const request: RequestInit & { duplex?: 'half' } = {
    method: init.method ?? 'GET',
    headers: init.headers,
    body: init.body,
    signal,
    redirect: 'manual',
    // Some undici versions fail a streamed body's 401 in their credentials retry.
    credentials: 'omit',
    ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}),
  };
  return fetch(url, request);
}

/** DNS pinning and private-network checks are shared with marketplace sync. */
export function validateUpstreamUrl(url: string): URL {
  const local = allowedLocalUpstream(url);
  if (local) return local;
  const parsed = parseDiscoveredPublicHttpsUrl(url, 'OAuth endpoint');
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (
    host.includes(':') ||
    /^[0-9.]+$/.test(host) ||
    /(?:^|\.)(?:local|internal|localhost|lan|home|invalid|test)$/.test(host)
  )
    throw new Error('invalid_url');
  return parsed;
}
/**
 * Sent with every discovery, registration and token request. Some providers'
 * edges refuse a bare product token (Brevo answers `canopy-web` with 503).
 *
 * The contact URL is the first brand pack's canonical marketing origin
 * (CAN-7958), read from the pack rather than the served brand: it identifies
 * the operator to the provider, whatever the marketing switch says. A pack
 * set without one sends the token alone.
 */
const MCP_OAUTH_USER_AGENT_CONTACT = WEB_BRANDS.find(
  (brand) => brand.web.marketing?.canonicalOrigin !== undefined,
)?.web.marketing?.canonicalOrigin;

export const MCP_OAUTH_USER_AGENT =
  MCP_OAUTH_USER_AGENT_CONTACT === undefined
    ? 'Mozilla/5.0 (compatible; Canopy/1.0)'
    : `Mozilla/5.0 (compatible; Canopy/1.0; +${MCP_OAUTH_USER_AGENT_CONTACT})`;

export const oauthFetch: OAuthFetch = async (url, init): Promise<Response> => {
  validateUpstreamUrl(url);
  const body = init?.body;
  if (body !== undefined && typeof body !== 'string')
    throw new Error('invalid_body');
  const headers = new Headers(init?.headers);
  if (!headers.has('user-agent'))
    headers.set('user-agent', MCP_OAUTH_USER_AGENT);
  const request: PublicHttpsRequestInit = {
    method: init?.method === 'POST' ? 'POST' : 'GET',
    headers: Object.fromEntries(headers.entries()),
    body,
  };
  const local = localUpstreamTarget(url);
  if (local) {
    const timeout = AbortSignal.timeout(15_000);
    return fetchLocalUpstream(
      local,
      request,
      init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    );
  }
  return fetchPublicHttpsResponse(url, request, {
    signal: init?.signal ?? undefined,
    maxBytes: 256 * 1024,
    streamEventResponses: true,
    timeoutMs: 15_000,
  });
};

export function fetchUpstreamStream(
  url: string,
  init: PublicHttpsRequestInit,
  options: { signal: AbortSignal },
): Promise<Response> {
  const local = localUpstreamTarget(url);
  return local
    ? fetchLocalUpstream(local, init, options.signal)
    : fetchPublicHttpsStream(url, init, options);
}
