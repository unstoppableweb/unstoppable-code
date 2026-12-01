import { CONFIDENTIAL_CIMD_CLIENTS } from './confidential-clients';
import type { HostedMcpServer } from './contract';
import type { OAuthServerIdentity } from './issuer';
import {
  GRANTABLE_GROUP_SCOPES,
  OFFLINE_ACCESS_SCOPE,
  RESERVED_GROUP_SCOPES,
} from './scopes';

/** Builds RFC 8414 authorization-server metadata for the configured issuer. */
export function authorizationServerMetadata(
  identity: OAuthServerIdentity,
): Record<string, unknown> {
  const issuer = identity.issuer.issuerUrl;
  const groupScopes = [
    ...new Set([
      ...GRANTABLE_GROUP_SCOPES.account,
      ...GRANTABLE_GROUP_SCOPES.tasks,
    ]),
  ].filter((scope) => !RESERVED_GROUP_SCOPES.includes(scope));
  const signingAlgorithms = [
    ...new Set(
      CONFIDENTIAL_CIMD_CLIENTS.flatMap((client) => client.algorithms),
    ),
  ];

  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    revocation_endpoint: `${issuer}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    revocation_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    token_endpoint_auth_signing_alg_values_supported: [...signingAlgorithms],
    revocation_endpoint_auth_signing_alg_values_supported: [
      ...signingAlgorithms,
    ],
    scopes_supported: [...groupScopes, OFFLINE_ACCESS_SCOPE],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

/** Builds RFC 9728 metadata for one hosted MCP resource. */
export function protectedResourceMetadata(
  identity: OAuthServerIdentity,
  server: HostedMcpServer,
): Record<string, unknown> {
  return {
    resource: identity.resources[server],
    authorization_servers: [identity.issuer.issuerUrl],
    scopes_supported: [...GRANTABLE_GROUP_SCOPES[server]],
    bearer_methods_supported: ['header'],
  };
}
