import { curatedMcpDesktopOnly } from '@canopy/protocol/mcp-catalog';
import {
  diagnosticUrl,
  discoverAuthorizationServerMetadata,
  isSameOAuthIssuer,
  OAuthError,
  parseAuthorizationServerMetadata,
  parseDiscoveredPublicHttpsUrl,
  selectTokenEndpointAuthMethod,
  supportsPkceS256,
  type AuthorizationServerMetadata,
  type TokenEndpointAuthMethod,
} from '@canopy/mcp-oauth-core';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import {
  LOCAL_BACKEND_API_BASE,
  brandWebHostnames,
  resolveBackendApiBase,
} from '@/lib/backend-api/config';
import { mcpConnectionsPublicBase } from '@/lib/mcp-connections/client-metadata';
import { oauthFetch } from '@/lib/mcp-connections/outbound';
import {
  encryptPlatformClientSecret,
  PlatformClientSecretUnsupportedError,
  platformClientRedirectUris,
  replacePlatformClientSecret,
} from '@/lib/mcp-connections/platform-clients';
import { authorizationServerMetadataJson } from '@/lib/mcp-connections/vault';
import type { Prisma } from '../../../../generated/client';
import { getCuratedMcpConnectionFieldsByKey } from '../catalog-service';
import { CatalogAdminServiceError } from './errors';
import type {
  CreatePlatformOAuthClientBody,
  UpdatePlatformOAuthClientBody,
} from './schemas';

const logger = loggerFor('curated-mcp-catalog-admin');

const NOT_FOUND = 'MCP platform OAuth client not found';

/**
 * Never selects the secret's key version, and the envelope itself only to
 * report whether there is one: no view or log carries the secret.
 */
const PLATFORM_CLIENT_SELECT = {
  id: true,
  externalId: true,
  issuer: true,
  clientId: true,
  clientSecretEnc: true,
  secretUpdatedAt: true,
  authorizationEndpoint: true,
  tokenEndpoint: true,
  metadata: true,
  serverKeys: true,
  active: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.McpPlatformOAuthClientSelect;

type PlatformClientRow = Prisma.McpPlatformOAuthClientGetPayload<{
  select: typeof PLATFORM_CLIENT_SELECT;
}>;

export interface PlatformOAuthClientView {
  externalId: string;
  /** Normalized as the broker compares issuers; fixed once created. */
  issuer: string;
  clientId: string;
  hasClientSecret: boolean;
  secretUpdatedAt: string | null;
  /** Pinned from discovery at creation; fixed once created. */
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** How a token request authenticates the client; null when no method fits. */
  tokenEndpointAuthMethod: TokenEndpointAuthMethod | null;
  /**
   * Whether the server sends RFC 9207 `iss`: sign-ins then use the bare
   * callback, otherwise the issuer-keyed one.
   */
  issParameterSupported: boolean;
  serverKeys: string[];
  active: boolean;
  notes: string | null;
  /** Every callback the broker may send with this client. */
  redirectUris: string[];
  createdAt: string;
  updatedAt: string;
}

export interface DeletedPlatformOAuthClient {
  deleted: true;
  externalId: string;
  /** Connections that signed in with the client and must sign in again. */
  connectionsAffected: number;
}

function prismaErrorCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

/**
 * The issuer as the broker holds one it discovered: a public HTTPS URL
 * (the cloud E2E harness's mock authorization server included) in its
 * serialized form, without a query or fragment. The secret's AAD binds this
 * exact string.
 */
function normalizeIssuer(value: string): string {
  let url: URL;
  try {
    url = parseDiscoveredPublicHttpsUrl(value, 'OAuth issuer');
  } catch {
    throw new CatalogAdminServiceError(
      400,
      'issuer must be a public HTTPS URL',
    );
  }
  if (url.search || url.hash)
    throw new CatalogAdminServiceError(
      400,
      'issuer must not have a query or fragment',
    );
  return url.toString();
}

/** Every key names a curated server the cloud broker may connect. */
async function assertServerKeysUsable(keys: readonly string[]): Promise<void> {
  const fields = await getCuratedMcpConnectionFieldsByKey(keys);
  const unknown = keys.filter((key) => !fields.has(key));
  if (unknown.length > 0)
    throw new CatalogAdminServiceError(
      400,
      `Unknown curated MCP server key${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}`,
    );
  const desktopOnly = keys.filter((key) => {
    const entry = fields.get(key);
    return entry !== undefined && curatedMcpDesktopOnly(entry);
  });
  if (desktopOnly.length > 0)
    throw new CatalogAdminServiceError(
      400,
      `Desktop-only curated MCP server${desktopOnly.length === 1 ? '' : 's'} cannot use a platform OAuth client: ${desktopOnly.join(', ')}`,
    );
}

async function assertIssuerAvailable(issuer: string): Promise<void> {
  const existing = await prisma.mcpPlatformOAuthClient.findMany({
    select: { issuer: true },
  });
  if (existing.some((client) => isSameOAuthIssuer(client.issuer, issuer)))
    throw duplicateIssuer();
}

function duplicateIssuer(): CatalogAdminServiceError {
  return new CatalogAdminServiceError(
    409,
    'An MCP platform OAuth client for this issuer already exists',
  );
}

/**
 * The issuer's metadata through the broker's own discovery and transport,
 * which requires PKCE with S256 as every sign-in does.
 */
async function discoverIssuer(
  issuer: string,
): Promise<AuthorizationServerMetadata> {
  let metadata: AuthorizationServerMetadata | null;
  try {
    metadata = await discoverAuthorizationServerMetadata(issuer, oauthFetch);
  } catch (error) {
    logger.warn('MCP platform OAuth client discovery failed', {
      classification:
        error instanceof OAuthError ? error.code : 'discovery_failed',
      issuer: diagnosticUrl(issuer),
    });
    metadata = null;
  }
  if (!metadata)
    throw new CatalogAdminServiceError(
      400,
      'Could not discover authorization server metadata for this issuer',
    );
  if (!supportsPkceS256(metadata))
    throw new CatalogAdminServiceError(
      400,
      'The authorization server does not advertise PKCE with S256',
    );
  return metadata;
}

function storedMetadata(
  row: Pick<PlatformClientRow, 'issuer' | 'metadata'>,
): AuthorizationServerMetadata | null {
  const raw = row.metadata;
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? parseAuthorizationServerMetadata(raw, row.issuer)
    : null;
}

/** Throws unless the server takes a client with (or without) a secret. */
function assertClientKindAccepted(
  metadata: AuthorizationServerMetadata | null,
  hasClientSecret: boolean,
): void {
  if (!metadata || selectTokenEndpointAuthMethod(metadata, hasClientSecret))
    return;
  throw new CatalogAdminServiceError(
    400,
    hasClientSecret
      ? 'The authorization server takes none of client_secret_basic, client_secret_post or none'
      : 'The authorization server takes no public clients; a clientSecret is required',
  );
}

/**
 * The public bases the broker addresses its callbacks under: the split
 * deployment's backend prefix, else `/api` on every brand web host and on
 * this request's trusted origin (a local or E2E origin among them).
 */
async function redirectBases(): Promise<string[]> {
  const backend = resolveBackendApiBase();
  if (backend !== LOCAL_BACKEND_API_BASE) return [backend];
  return [
    ...new Set([
      ...brandWebHostnames().map(
        (host) => `https://${host}${LOCAL_BACKEND_API_BASE}`,
      ),
      await mcpConnectionsPublicBase(),
    ]),
  ];
}

function toView(
  row: PlatformClientRow,
  bases: readonly string[],
): PlatformOAuthClientView {
  const metadata = storedMetadata(row);
  const hasClientSecret = row.clientSecretEnc !== null;
  return {
    externalId: row.externalId,
    issuer: row.issuer,
    clientId: row.clientId,
    hasClientSecret,
    secretUpdatedAt: row.secretUpdatedAt?.toISOString() ?? null,
    authorizationEndpoint: row.authorizationEndpoint,
    tokenEndpoint: row.tokenEndpoint,
    tokenEndpointAuthMethod: metadata
      ? selectTokenEndpointAuthMethod(metadata, hasClientSecret)
      : null,
    issParameterSupported:
      metadata?.authorizationResponseIssParameterSupported === true,
    serverKeys: [...row.serverKeys],
    active: row.active,
    notes: row.notes,
    redirectUris: bases.flatMap((base) =>
      platformClientRedirectUris(base, row.issuer),
    ),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function requireClient(externalId: string): Promise<PlatformClientRow> {
  const row = await prisma.mcpPlatformOAuthClient.findUnique({
    where: { externalId },
    select: PLATFORM_CLIENT_SELECT,
  });
  if (!row) throw new CatalogAdminServiceError(404, NOT_FOUND);
  return row;
}

export async function listPlatformOAuthClients(): Promise<{
  clients: PlatformOAuthClientView[];
}> {
  const rows = await prisma.mcpPlatformOAuthClient.findMany({
    orderBy: [{ issuer: 'asc' }, { id: 'asc' }],
    select: PLATFORM_CLIENT_SELECT,
  });
  const bases = await redirectBases();
  return { clients: rows.map((row) => toView(row, bases)) };
}

export async function getPlatformOAuthClient(
  externalId: string,
): Promise<{ client: PlatformOAuthClientView }> {
  const row = await requireClient(externalId);
  return { client: toView(row, await redirectBases()) };
}

export async function createPlatformOAuthClient(
  input: CreatePlatformOAuthClientBody,
  adminId: number,
): Promise<{ client: PlatformOAuthClientView }> {
  const issuer = normalizeIssuer(input.issuer);
  await assertServerKeysUsable(input.serverKeys);
  await assertIssuerAvailable(issuer);
  const metadata = await discoverIssuer(issuer);
  assertClientKindAccepted(metadata, input.clientSecret !== undefined);
  const envelope =
    input.clientSecret === undefined
      ? null
      : encryptPlatformClientSecret(issuer, input.clientSecret);
  let row: PlatformClientRow;
  try {
    row = await prisma.mcpPlatformOAuthClient.create({
      data: {
        issuer,
        clientId: input.clientId,
        clientSecretEnc: envelope?.clientSecretEnc ?? null,
        tokenKeyVersion: envelope?.tokenKeyVersion ?? null,
        secretUpdatedAt: envelope ? new Date() : null,
        authorizationEndpoint: metadata.authorizationEndpoint,
        tokenEndpoint: metadata.tokenEndpoint,
        metadata: authorizationServerMetadataJson(metadata),
        serverKeys: [...input.serverKeys],
        active: input.active ?? true,
        notes: input.notes || null,
      },
      select: PLATFORM_CLIENT_SELECT,
    });
  } catch (error) {
    if (prismaErrorCode(error) === 'P2002') throw duplicateIssuer();
    throw error;
  }
  logger.info('Admin created MCP platform OAuth client', {
    adminId,
    externalId: row.externalId,
    issuer: diagnosticUrl(row.issuer),
    serverKeys: row.serverKeys,
    hasClientSecret: envelope !== null,
  });
  return { client: toView(row, await redirectBases()) };
}

/**
 * Rotates or clears the secret (with every registration materialized from
 * the client, in one transaction), rebinds server keys, and sets `active` or
 * notes. The issuer, client ID and endpoints never change: a different client
 * is a new one.
 */
export async function updatePlatformOAuthClient(
  externalId: string,
  patch: UpdatePlatformOAuthClientBody,
  adminId: number,
): Promise<{ client: PlatformOAuthClientView }> {
  const existing = await requireClient(externalId);
  if (patch.serverKeys !== undefined)
    await assertServerKeysUsable(patch.serverKeys);
  const { clientSecret } = patch;
  if (clientSecret !== undefined)
    assertClientKindAccepted(storedMetadata(existing), clientSecret !== null);
  let row: PlatformClientRow;
  try {
    row = await prisma.$transaction(async (tx): Promise<PlatformClientRow> => {
      if (clientSecret !== undefined)
        await replacePlatformClientSecret(tx, existing.id, clientSecret);
      return tx.mcpPlatformOAuthClient.update({
        where: { id: existing.id },
        data: {
          ...(patch.serverKeys !== undefined
            ? { serverKeys: [...patch.serverKeys] }
            : {}),
          ...(patch.active !== undefined ? { active: patch.active } : {}),
          ...(patch.notes !== undefined ? { notes: patch.notes || null } : {}),
        },
        select: PLATFORM_CLIENT_SELECT,
      });
    });
  } catch (error) {
    if (error instanceof PlatformClientSecretUnsupportedError)
      throw new CatalogAdminServiceError(
        409,
        clientSecret === null
          ? 'The authorization server takes no public clients; keep a client secret'
          : 'The authorization server takes none of client_secret_basic, client_secret_post or none',
      );
    if (prismaErrorCode(error) === 'P2025')
      throw new CatalogAdminServiceError(404, NOT_FOUND);
    throw error;
  }
  logger.info('Admin updated MCP platform OAuth client', {
    adminId,
    externalId: row.externalId,
    fields: Object.keys(patch).sort(),
    ...(clientSecret !== undefined
      ? { secret: clientSecret === null ? 'cleared' : 'rotated' }
      : {}),
  });
  return { client: toView(row, await redirectBases()) };
}

/**
 * Deletes the client and, by cascade, every registration materialized from
 * it. Connections that signed in with it keep their access token until it
 * expires and then need a new sign-in.
 */
export async function deletePlatformOAuthClient(
  externalId: string,
  adminId: number,
): Promise<DeletedPlatformOAuthClient> {
  const deleted = await prisma.$transaction(
    async (tx): Promise<{ id: number; connectionsAffected: number } | null> => {
      const row = await tx.mcpPlatformOAuthClient.findUnique({
        where: { externalId },
        select: { id: true },
      });
      if (!row) return null;
      const connectionsAffected = await tx.mcpConnection.count({
        where: { clientRegistration: { is: { platformClientId: row.id } } },
      });
      await tx.mcpPlatformOAuthClient.delete({ where: { id: row.id } });
      return { id: row.id, connectionsAffected };
    },
  );
  if (!deleted) throw new CatalogAdminServiceError(404, NOT_FOUND);
  logger.info('Admin deleted MCP platform OAuth client', {
    adminId,
    externalId,
    connectionsAffected: deleted.connectionsAffected,
  });
  return {
    deleted: true,
    externalId,
    connectionsAffected: deleted.connectionsAffected,
  };
}
