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

export type McpConnectionAadScope = Pick<
  McpConnection,
  'ownerType' | 'userId' | 'ownerOrganizationId' | 'serverKey' | 'configId'
>;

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

export function isClientIdMetadataDocumentRegistration(
  registration: Pick<McpOAuthClientRegistration, 'source'>,
): boolean {
  return registration.source === 'METADATA_DOCUMENT';
}

export function isSuppliedClientRegistration(
  registration: Pick<McpOAuthClientRegistration, 'source'>,
): boolean {
  return registration.source === 'SUPPLIED';
}

export function hasRecordedPkceSupport(
  registration: McpOAuthClientRegistration,
): boolean {
  const methods = storedJson(registration)?.code_challenge_methods_supported;
  return Array.isArray(methods) && methods.includes('S256');
}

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

export function registrationMetadataJson(
  metadata: AuthorizationServerMetadata,
  tokenEndpointAuthMethod: TokenEndpointAuthMethod,
  options: { clientIdMetadataDocument?: boolean } = {},
): Prisma.InputJsonObject {
  return {
    ...authorizationServerMetadataJson(metadata),
    token_endpoint_auth_method: tokenEndpointAuthMethod,
    ...(options.clientIdMetadataDocument
      ? { client_id_metadata_document: true }
      : {}),
  };
}

export function registrationConfig(
  registration: McpOAuthClientRegistration,
): RegistrationConfig {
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

function holdsSuppliedClientSecret(
  registration: Pick<McpOAuthClientRegistration, 'source' | 'clientSecretEnc'>,
): boolean {
  return (
    isSuppliedClientRegistration(registration) &&
    registration.clientSecretEnc !== null
  );
}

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
