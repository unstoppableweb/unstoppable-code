import { exchangeAuthorizationCode } from './authorization-codes';
import { serverForIdentityResource, type OAuthServerIdentity } from './issuer';
import { oauthError, oauthJson } from './oauth-http';
import { SCOPE_PARAMETER_MAX_LENGTH } from './scopes';
import { rotateRefreshToken } from './token-families';
import type { OAuthStoreErrorCode, OAuthStoreResult } from './contract';
import type { TokenExchangeResult } from './token-families';

const TOKEN_PARAMETER_MAX_LENGTH = 2048;

function storeErrorResponse(error: OAuthStoreErrorCode): Response {
  switch (error) {
    case 'invalid_grant':
    case 'invalid_scope':
    case 'invalid_target':
    case 'invalid_request':
      return oauthError(error);
    default:
      return oauthError('invalid_grant');
  }
}

function tokenResponse(
  result: OAuthStoreResult<TokenExchangeResult>,
): Response {
  if (!result.ok) return storeErrorResponse(result.error);
  return oauthJson({
    token_type: 'Bearer',
    access_token: result.value.accessToken,
    refresh_token: result.value.refreshToken,
    expires_in: result.value.expiresIn,
    scope: result.value.scope,
  });
}

/** Validate and handle an OAuth authorization-code or refresh-token grant. */
export async function handleTokenRequest(
  params: ReadonlyMap<string, string>,
  identity: OAuthServerIdentity,
  now?: Date,
): Promise<Response> {
  const grantType = params.get('grant_type');
  if (grantType === undefined) return oauthError('invalid_request');
  if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
    return oauthError('unsupported_grant_type');
  }

  const clientId = params.get('client_id');
  if (clientId === undefined || clientId.length > TOKEN_PARAMETER_MAX_LENGTH) {
    return oauthError('invalid_request');
  }

  const resource = params.get('resource');
  if (resource === undefined || resource.length > TOKEN_PARAMETER_MAX_LENGTH) {
    return oauthError('invalid_request');
  }
  if (serverForIdentityResource(identity, resource) === null) {
    return oauthError('invalid_target');
  }

  if (grantType === 'authorization_code') {
    const code = params.get('code');
    const redirectUri = params.get('redirect_uri');
    const codeVerifier = params.get('code_verifier');
    if (
      code === undefined ||
      redirectUri === undefined ||
      redirectUri.length > TOKEN_PARAMETER_MAX_LENGTH ||
      codeVerifier === undefined ||
      codeVerifier.length < 43 ||
      codeVerifier.length > 128
    ) {
      return oauthError('invalid_request');
    }

    const result = await exchangeAuthorizationCode({
      code,
      clientId,
      redirectUri,
      codeVerifier,
      resource,
      issuer: identity.issuer,
      now,
    });
    return tokenResponse(result);
  }

  const refreshToken = params.get('refresh_token');
  const scope = params.get('scope');
  if (
    refreshToken === undefined ||
    (scope !== undefined && scope.length > SCOPE_PARAMETER_MAX_LENGTH)
  ) {
    return oauthError('invalid_request');
  }

  const input = {
    refreshToken,
    clientId,
    resource,
    issuer: identity.issuer,
    now,
  };
  const result =
    scope === undefined
      ? await rotateRefreshToken(input)
      : await rotateRefreshToken({ ...input, scope });
  return tokenResponse(result);
}
