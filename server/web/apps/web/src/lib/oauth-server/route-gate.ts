import { BRAND_BY_HOSTNAME } from '@canopy/brand/web';
import { normalizeHost, requireBrandForRequest } from '@/lib/brand';
import { isAgentConnectionBrand } from './contract';
import { oauthServerIdentityFor, type OAuthServerIdentity } from './issuer';
import { oauthNotFound } from './oauth-http';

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
  if (!isOAuthServedHost(requestHeaders)) return null;
  const brand = await requireBrandForRequest(requestOrHeaders);
  if (brand instanceof Response || !isAgentConnectionBrand(brand.id)) {
    return null;
  }
  return oauthServerIdentityFor(brand.id);
}

export async function resolveEnabledOAuthServer(
  request: Request,
): Promise<OAuthServerIdentity | Response> {
  return (await resolveIdentityForRequest(request)) ?? oauthNotFound();
}

export async function resolveEnabledOAuthServerForHeaders(
  headers: Headers,
): Promise<OAuthServerIdentity | null> {
  return resolveIdentityForRequest(headers);
}
