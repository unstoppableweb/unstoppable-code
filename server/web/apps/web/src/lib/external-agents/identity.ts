import { requireBrandForRequest } from '@/lib/brand';
import { isAgentConnectionBrand } from '@/lib/oauth-server/contract';
import {
  oauthServerIdentityFor,
  type OAuthServerIdentity,
} from '@/lib/oauth-server/issuer';

export async function resolveExternalAgentsIdentity(
  request: Request,
): Promise<OAuthServerIdentity | null> {
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response || !isAgentConnectionBrand(brand.id)) {
    return null;
  }
  return oauthServerIdentityFor(brand.id);
}
