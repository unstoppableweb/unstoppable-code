import { oauthError } from './oauth-http';
import type { OAuthServerIdentity } from './issuer';
import { revokeToken, type RevokeTokenInput } from './token-families';

/** Handle one RFC 7009 token revocation request. */
export async function handleRevokeRequest(
  params: ReadonlyMap<string, string>,
  identity: OAuthServerIdentity,
  now?: Date,
): Promise<Response> {
  const token = params.get('token');
  const clientId = params.get('client_id');
  if (token === undefined || token.length === 0) {
    return oauthError('invalid_request');
  }
  if (
    clientId === undefined ||
    clientId.length === 0 ||
    clientId.length > 2048
  ) {
    return oauthError('invalid_request');
  }

  const success = (): Response =>
    new Response(null, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });

  if (token.length > 256) return success();

  const tokenTypeHint = params.get('token_type_hint');
  const input: RevokeTokenInput = {
    token,
    clientId,
    issuer: identity.issuer,
    now,
  };
  if (tokenTypeHint === 'access_token' || tokenTypeHint === 'refresh_token') {
    input.tokenTypeHint = tokenTypeHint;
  }
  await revokeToken(input);

  return success();
}
