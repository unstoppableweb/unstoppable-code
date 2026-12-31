import { SSO_SERVER_PROVIDER_ID } from '../account-api-contracts';
import { resolveWebSignInProviderConfig } from './config';
import { createGenericOAuthPlugin } from './generic-oauth-plugin';
import { createOidcClientPlugin } from './oidc-client-plugin';

export function createWebSignInOAuthPlugin(): ReturnType<
  typeof createGenericOAuthPlugin
> {
  const providers = resolveWebSignInProviderConfig();
  const provider = providers[0];
  return provider?.providerId === SSO_SERVER_PROVIDER_ID
    ? createOidcClientPlugin(provider)
    : createGenericOAuthPlugin(providers);
}
