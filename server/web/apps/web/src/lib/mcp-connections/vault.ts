import type { CuratedMcpOAuthHints } from '@canopy/protocol/mcp-catalog';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { listActiveCuratedServers } from '@/lib/curated-mcp/catalog-service';
import {
  AAD_FIELD_SEPARATOR,
  encryptSecret,
  decryptSecret,
} from '@/lib/crypto/envelope-encryption';
import type {
  McpConnection,
  McpOAuthClientRegistration,
  McpPlatformOAuthClient,
  Prisma,
} from '../../../generated/client';
import {
  diagnosticUrl,
  isTokenEndpointAuthMethod,
  parseAuthorizationServerMetadata,
  OAuthError,
  type AuthorizationServerMetadata,
  type ClientRegistration,
  type TokenEndpointAuthMethod,
} from '@canopy/mcp-oauth-core';

const log = loggerFor('mcp-connections');

export interface RegistrationConfig
  extends AuthorizationServerMetadata, ClientRegistration {
  redirectUri: string;
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
}

export function buildMcpConnectionAad(input: {
  userId: number;
  serverKey: string;
  configId: string;
}): string {
  // Reject the separator so callers cannot alias another scope's AAD.
  if (
    [input.serverKey, input.configId].some((field) =>
      field.includes(AAD_FIELD_SEPARATOR),
    )
  )
    throw new Error('invalid_scope');
  return [
    'mcp-connection',
    String(input.userId),
    input.serverKey,
    input.configId,
  ].join(AAD_FIELD_SEPARATOR);
}
/**
 * The AAD of a connection the organization owns (CAN-6244): bound to the
 * organization, never to the person who signed it in, under its own prefix
 * so it can never equal a personal row's AAD.
 */
export function buildOrganizationMcpConnectionAad(input: {
  organizationId: number;
  serverKey: string;
  configId: string;
}): string {
  if (
    [input.serverKey, input.configId].some((field) =>
      field.includes(AAD_FIELD_SEPARATOR),
    )
  )
    throw new Error('invalid_scope');
  return [
    'mcp-connection-org',
    String(input.organizationId),
    input.serverKey,
    input.configId,
  ].join(AAD_FIELD_SEPARATOR);
}

/** The fields of a connection row that decide its token AAD. */
export type McpConnectionAadScope = Pick<
  McpConnection,
  'ownerType' | 'userId' | 'ownerOrganizationId' | 'serverKey' | 'configId'
>;

/** The AAD scope of a person's own connection, for the personal lane. */
export function personalMcpConnectionAadScope(input: {
  userId: number;
  serverKey: string;
  configId: string;
}): McpConnectionAadScope {
  return {
    ownerType: 'USER',
    userId: input.userId,
    ownerOrganizationId: null,
    serverKey: input.serverKey,
    configId: input.configId,
  };
}

/**
 * The AAD for a connection row, by its owner lane. A personal row keeps the
 * exact bytes it always had; an organization row is bound to its
 * organization. A row whose owner fields disagree with its lane (the database
 * check forbids it) is refused rather than encrypted under a guessed owner.
 */
export function mcpConnectionAadFor(row: McpConnectionAadScope): string {
  if (row.ownerType === 'ORGANIZATION') {
    if (row.ownerOrganizationId === null || row.userId !== null)
      throw new Error('invalid_scope');
    return buildOrganizationMcpConnectionAad({
      organizationId: row.ownerOrganizationId,
      serverKey: row.serverKey,
      configId: row.configId,
    });
  }
  if (row.userId === null || row.ownerOrganizationId !== null)
    throw new Error('invalid_scope');
  return buildMcpConnectionAad({
    userId: row.userId,
    serverKey: row.serverKey,
    configId: row.configId,
  });
}

export function registrationAad(issuer: string): string {
  return ['mcp-client-registration', issuer].join(AAD_FIELD_SEPARATOR);
}
export function encryptTokens(
  row: McpConnectionAadScope,
  accessToken: string,
  refreshToken?: string | null,
): Pick<
  McpConnection,
  'accessTokenEnc' | 'refreshTokenEnc' | 'tokenKeyVersion'
> {
  const aad = mcpConnectionAadFor(row);
  const access = encryptSecret(accessToken, aad);
  const refresh = refreshToken ? encryptSecret(refreshToken, aad) : null;
  return {
    accessTokenEnc: access.envelope,
    refreshTokenEnc: refresh?.envelope ?? null,
    tokenKeyVersion: access.keyVersion,
  };
}
export function isRegistrationStale(
  registration: McpOAuthClientRegistration,
): boolean {
  return (
    registration.redirectOrigin !== null &&
    registration.clientSecretExpiresAt !== null &&
    registration.clientSecretExpiresAt.getTime() <= Date.now() + 30_000
  );
}

/**
 * Retires a shared registration its token endpoint rejected
 * (`invalid_client`), so the next start registers a fresh client. A platform
 * client is the operator's to replace, never something to swap for a dynamic
 * registration, so its rejection is logged for them instead.
 */
export async function evictRejectedRegistration(
  registration: McpOAuthClientRegistration,
): Promise<void> {
  if (registration.platformClientId !== null) {
    log.error('MCP platform OAuth client rejected by its token endpoint', {
      classification: 'invalid_client',
      platformClientId: registration.platformClientId,
      registrationId: registration.id,
      issuer: diagnosticUrl(registration.authServerIssuer),
    });
    return;
  }
  if (registration.redirectOrigin === null) return;
  await prisma.mcpOAuthClientRegistration.updateMany({
    where: { id: registration.id, redirectOrigin: { not: null } },
    data: { clientSecretExpiresAt: new Date(0) },
  });
}

function storedJson(
  registration: McpOAuthClientRegistration,
): Prisma.JsonObject | null {
  const raw = registration.metadata;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

/**
 * Whether the registration is a Client ID Metadata Document client rather
 * than one the server registered or the user brought. Its sign-ins always
 * require the server's RFC 9207 `iss`.
 */
export function isClientIdMetadataDocumentRegistration(
  registration: Pick<McpOAuthClientRegistration, 'source'>,
): boolean {
  return registration.source === 'METADATA_DOCUMENT';
}

/**
 * Whether the registration is a client the user brought. It is read from the
 * row's recorded source, never from its callback origin: retiring a shared
 * dynamic registration clears that origin while connections still reference
 * it.
 */
export function isSuppliedClientRegistration(
  registration: Pick<McpOAuthClientRegistration, 'source'>,
): boolean {
  return registration.source === 'SUPPLIED';
}

/**
 * Whether the registration recorded that its server takes PKCE with S256.
 * One stored before that was recorded has not been checked yet.
 */
export function hasRecordedPkceSupport(
  registration: McpOAuthClientRegistration,
): boolean {
  const methods = storedJson(registration)?.code_challenge_methods_supported;
  return Array.isArray(methods) && methods.includes('S256');
}

/** The registration's stored metadata with the server's PKCE methods added. */
export function withRecordedPkceSupport(
  registration: McpOAuthClientRegistration,
  codeChallengeMethods: readonly string[],
): Prisma.JsonObject {
  return {
    ...storedJson(registration),
    code_challenge_methods_supported: [...codeChallengeMethods],
  };
}

function storedMetadata(registration: McpOAuthClientRegistration): {
  stored: Prisma.JsonObject;
  metadata: AuthorizationServerMetadata;
} | null {
  const stored = storedJson(registration);
  const metadata =
    stored &&
    parseAuthorizationServerMetadata(stored, registration.authServerIssuer);
  return stored && metadata ? { stored, metadata } : null;
}

/**
 * An authorization server's metadata under its wire names, which
 * `parseAuthorizationServerMetadata` reads back unchanged.
 */
export function authorizationServerMetadataJson(
  metadata: AuthorizationServerMetadata,
): Prisma.InputJsonObject {
  return {
    issuer: metadata.issuer,
    authorization_response_iss_parameter_supported:
      metadata.authorizationResponseIssParameterSupported,
    authorization_endpoint: metadata.authorizationEndpoint,
    token_endpoint: metadata.tokenEndpoint,
    registration_endpoint: metadata.registrationEndpoint,
    scopes_supported: metadata.scopesSupported,
    ...(metadata.tokenEndpointAuthMethodsSupported
      ? {
          token_endpoint_auth_methods_supported:
            metadata.tokenEndpointAuthMethodsSupported,
        }
      : {}),
    client_id_metadata_document_supported:
      metadata.clientIdMetadataDocumentSupported,
    code_challenge_methods_supported: metadata.codeChallengeMethodsSupported,
  };
}

/**
 * The `metadata` JSON a registration row stores: the server's metadata under
 * its wire names, which {@link registrationConfig} validates again on every
 * use, and the client's own token endpoint method (RFC 7591).
 */
export function registrationMetadataJson(
  metadata: AuthorizationServerMetadata,
  tokenEndpointAuthMethod: TokenEndpointAuthMethod,
  options: { clientIdMetadataDocument?: boolean } = {},
): Prisma.InputJsonObject {
  return {
    ...authorizationServerMetadataJson(metadata),
    // The client's own method (RFC 7591), which every token request for this
    // registration uses; see registrationConfig.
    token_endpoint_auth_method: tokenEndpointAuthMethod,
    ...(options.clientIdMetadataDocument
      ? { client_id_metadata_document: true }
      : {}),
  };
}

export function registrationConfig(
  registration: McpOAuthClientRegistration,
): RegistrationConfig {
  // Stored metadata uses the wire names, so validation remains identical on refresh.
  const parsed = storedMetadata(registration);
  if (!parsed) throw new OAuthError('invalid_metadata');
  const { stored, metadata } = parsed;
  const clientSecret =
    registration.clientSecretEnc && registration.tokenKeyVersion
      ? decryptSecret(
          registration.clientSecretEnc,
          registration.tokenKeyVersion,
          registrationAad(registration.authServerIssuer),
        )
      : undefined;
  // A registration stored before its method was recorded keeps the one it
  // always used.
  const storedMethod = stored.token_endpoint_auth_method;
  return {
    ...metadata,
    clientId: registration.clientId,
    clientSecretExpiresAt: registration.clientSecretExpiresAt ?? undefined,
    redirectUri: registration.redirectUri,
    clientSecret,
    tokenEndpointAuthMethod: isTokenEndpointAuthMethod(storedMethod)
      ? storedMethod
      : clientSecret
        ? 'client_secret_post'
        : 'none',
  };
}

/**
 * The endpoint a URL names, for comparison with a catalog pin: scheme, host,
 * port and path, where one trailing slash names the same path. A query or
 * fragment names no other endpoint.
 */
function pinnedEndpointIdentity(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const path = url.pathname.endsWith('/')
    ? url.pathname.slice(0, -1)
    : url.pathname;
  return `${url.protocol}//${url.host}${path}`;
}

function isPinnedEndpoint(pin: string, endpoint: string): boolean {
  const pinned = pinnedEndpointIdentity(pin);
  return pinned !== null && pinned === pinnedEndpointIdentity(endpoint);
}

/**
 * Whether metadata names exactly the pinned authorization and token
 * endpoints: the same scheme, host, port and path, where one trailing slash
 * names the same path and a query or fragment is ignored.
 */
export function namesPinnedEndpoints(
  pins: { readonly authorizationUrl: string; readonly tokenUrl: string },
  metadata: Pick<
    AuthorizationServerMetadata,
    'authorizationEndpoint' | 'tokenEndpoint'
  >,
): boolean {
  return (
    isPinnedEndpoint(pins.authorizationUrl, metadata.authorizationEndpoint) &&
    isPinnedEndpoint(pins.tokenUrl, metadata.tokenEndpoint)
  );
}

/**
 * Whether the catalog pins this entry's authorization server and, given
 * metadata, the metadata names exactly the pinned authorization and token
 * endpoints. A pin is a pair of endpoint URLs, not an origin: the same host
 * under another path can be another tenant's authorization server.
 */
export function isSuppliedSecretIssuerPinned(
  entry: { oauthHints?: CuratedMcpOAuthHints } | undefined,
  metadata?: Pick<
    AuthorizationServerMetadata,
    'authorizationEndpoint' | 'tokenEndpoint'
  >,
): boolean {
  const hints = entry?.oauthHints;
  if (
    !hints?.authorizationUrl ||
    !hints.tokenUrl ||
    !pinnedEndpointIdentity(hints.authorizationUrl) ||
    !pinnedEndpointIdentity(hints.tokenUrl)
  )
    return false;
  return (
    !metadata ||
    namesPinnedEndpoints(
      { authorizationUrl: hints.authorizationUrl, tokenUrl: hints.tokenUrl },
      metadata,
    )
  );
}

type PlatformClientPins = Pick<
  McpPlatformOAuthClient,
  'id' | 'issuer' | 'clientId' | 'authorizationEndpoint' | 'tokenEndpoint'
>;

/**
 * Whether a registration materialized from a platform client still matches
 * it: the client's own row for its current client ID, stored under its exact
 * issuer (the secret's AAD), whose stored metadata names exactly the client's
 * pinned endpoints.
 */
export function isPlatformRegistrationPinned(
  client: PlatformClientPins,
  registration: McpOAuthClientRegistration,
): boolean {
  const metadata = storedMetadata(registration)?.metadata;
  return (
    registration.platformClientId === client.id &&
    registration.clientId === client.clientId &&
    registration.authServerIssuer === client.issuer &&
    metadata !== undefined &&
    namesPinnedEndpoints(
      {
        authorizationUrl: client.authorizationEndpoint,
        tokenUrl: client.tokenEndpoint,
      },
      metadata,
    )
  );
}

/**
 * Whether a connection may sign in or refresh with a platform client's
 * registration: the client is active, still bound to the connection's curated
 * server key, and the registration still names its pinned endpoints. So
 * unbinding a key, deactivating the client or moving a pin stops every grant
 * on its next callback or refresh. A custom connection never qualifies.
 */
export function isPlatformClientUsableFor(
  connection: Pick<McpConnection, 'kind' | 'serverKey'>,
  client: PlatformClientPins &
    Pick<McpPlatformOAuthClient, 'active' | 'serverKeys'>,
  registration: McpOAuthClientRegistration,
): boolean {
  return (
    client.active &&
    connection.kind === 'CURATED' &&
    client.serverKeys.includes(connection.serverKey) &&
    isPlatformRegistrationPinned(client, registration)
  );
}

/** Whether the registration holds a client secret the user supplied. */
function holdsSuppliedClientSecret(
  registration: Pick<McpOAuthClientRegistration, 'source' | 'clientSecretEnc'>,
): boolean {
  return (
    isSuppliedClientRegistration(registration) &&
    registration.clientSecretEnc !== null
  );
}

/**
 * Whether a token request (code exchange or refresh) may send this
 * registration's client secret. A secret the user supplied goes only to the
 * endpoints the catalog currently pins for the connection's entry, so a
 * registration stored under an older rule, or a pin the catalog has since
 * changed, never sends it anywhere else. A platform client's registration is
 * used at all only while {@link isPlatformClientUsableFor} holds. A secret the
 * server issued is its own.
 */
export async function mayUseClientSecret(
  connection: Pick<McpConnection, 'brandId' | 'serverKey' | 'kind'>,
  registration: McpOAuthClientRegistration,
): Promise<boolean> {
  if (registration.platformClientId !== null) {
    const client = await prisma.mcpPlatformOAuthClient.findUnique({
      where: { id: registration.platformClientId },
    });
    return (
      client !== null &&
      isPlatformClientUsableFor(connection, client, registration)
    );
  }
  if (!holdsSuppliedClientSecret(registration)) return true;
  const metadata = storedMetadata(registration)?.metadata;
  const brand =
    metadata && connection.brandId !== null
      ? await prisma.brand.findUnique({
          where: { id: connection.brandId },
          select: { key: true },
        })
      : null;
  if (!metadata || !brand) return false;
  const entry = (await listActiveCuratedServers(brand.key)).find(
    (server): boolean => server.key === connection.serverKey,
  );
  return isSuppliedSecretIssuerPinned(entry, metadata);
}
export const publicConnectionSelect = {
  externalId: true,
  serverKey: true,
  configId: true,
  kind: true,
  displayName: true,
  label: true,
  isDefault: true,
  upstreamUrl: true,
  authMode: true,
  status: true,
  routeId: true,
  enabledTools: true,
  enabled: true,
  expiresAt: true,
  lastError: true,
  connectedAt: true,
  extraHeadersEnc: true,
} as const;
type PublicSource = {
  externalId: string;
  upstreamUrl: string;
  extraHeadersEnc: string | null;
};
export type PublicConnection<
  T extends PublicSource = Prisma.McpConnectionGetPayload<{
    select: typeof publicConnectionSelect;
  }>,
> = Omit<T, 'externalId' | 'upstreamUrl' | 'extraHeadersEnc'> & {
  id: string;
  upstreamHost: string;
  /** Header names and values never leave the vault. */
  hasExtraHeaders: boolean;
};

export function publicConnection<T extends PublicSource>(
  row: T,
): PublicConnection<T> {
  const { externalId, upstreamUrl, extraHeadersEnc, ...rest } = row;
  return {
    id: externalId,
    ...rest,
    upstreamHost: new URL(upstreamUrl).hostname,
    hasExtraHeaders: Boolean(extraHeadersEnc),
  };
}
