import { requireBrandForRequest } from '@/lib/brand';
import { isAgentConnectionBrand } from '@/lib/oauth-server/contract';
import {
  oauthServerIdentityFor,
  type OAuthServerIdentity,
} from '@/lib/oauth-server/issuer';

/**
 * The canonical OAuth identity for a signed-in External agents request.
 * Unlike the public OAuth routes, these session routes may arrive through
 * the configured backend API host, whose brand comes from the request's
 * origin, so the OAuth host allowlist does not apply here.
 */
export async function resolveExternalAgentsIdentity(
  request: Request,
): Promise<OAuthServerIdentity | null> {
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response || !isAgentConnectionBrand(brand.id)) {
    return null;
  }
  return oauthServerIdentityFor(brand.id);
}
