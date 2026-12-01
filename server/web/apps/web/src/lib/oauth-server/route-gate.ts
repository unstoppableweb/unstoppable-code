import { BRAND_BY_HOSTNAME } from '@canopy/brand/web';
import { normalizeHost, requireBrandForRequest } from '@/lib/brand';
import { isMcpServerEnabledForEnvironment } from '@/lib/feature-flags/mcp-server';
import { isAgentConnectionBrand } from './contract';
import { oauthServerIdentityFor, type OAuthServerIdentity } from './issuer';
import { oauthNotFound } from './oauth-http';

/**
 * Whether the request names a host on the closed brand allowlist, or a local
 * development host. Unlike general brand resolution there is no unknown-host
 * fallback and no backend-API-host route: these endpoints are served only on
 * brand hosts (D15).
 */
function isOAuthServedHost(headers: Headers): boolean {
  const forwarded = headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const host = normalizeHost(forwarded || headers.get('host'));
  if (host === null) return false;
  return (
    host === 'localhost' || host === '127.0.0.1' || BRAND_BY_HOSTNAME.has(host)
  );
}

async function resolveIdentityForRequest(
  requestOrHeaders: Request | Headers,
): Promise<OAuthServerIdentity | null> {
  const requestHeaders =
    requestOrHeaders instanceof Request
      ? requestOrHeaders.headers
      : requestOrHeaders;
  if (!(await isMcpServerEnabledForEnvironment())) return null;
  if (!isOAuthServedHost(requestHeaders)) return null;
  const brand = await requireBrandForRequest(requestOrHeaders);
  if (brand instanceof Response || !isAgentConnectionBrand(brand.id)) {
    return null;
  }
  return oauthServerIdentityFor(brand.id);
}

/**
 * The canonical identity a public OAuth route answers as, or a 404 while the
 * surface is off, the host is not an allowlisted brand host, or that brand
 * has no canonical origin in this environment.
 */
export async function resolveEnabledOAuthServer(
  request: Request,
): Promise<OAuthServerIdentity | Response> {
  return (await resolveIdentityForRequest(request)) ?? oauthNotFound();
}

/**
 * The server-component/action counterpart to {@link resolveEnabledOAuthServer}.
 * It applies the same public host and environment gates without creating a
 * Response in a context that must use Next's `notFound()` control flow.
 */
export async function resolveEnabledOAuthServerForHeaders(
  headers: Headers,
): Promise<OAuthServerIdentity | null> {
  return resolveIdentityForRequest(headers);
}
