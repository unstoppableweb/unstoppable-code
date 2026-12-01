import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import {
  diagnosticUrl,
  isSameOAuthIssuer,
  parseAuthorizationServerMetadata,
  selectTokenEndpointAuthMethod,
  type AuthorizationServerMetadata,
} from '@canopy/mcp-oauth-core';
import { prisma } from '@/lib/prisma';
import { encryptSecret } from '@/lib/crypto/envelope-encryption';
import { loggerFor } from '@/lib/logger';
import type {
  McpOAuthClientRegistration,
  McpPlatformOAuthClient,
  Prisma,
} from '../../../generated/client';
import {
  callbackRedirectUri,
  issuerRedirectKey,
  mcpConnectionCallbackUrl,
} from './client-metadata';
import {
  isPlatformRegistrationPinned,
  namesPinnedEndpoints,
  registrationAad,
  registrationMetadataJson,
} from './vault';

const log = loggerFor('mcp-connections');

/** A platform client's secret as it and its registrations store it. */
export interface PlatformClientSecretEnvelope {
  readonly clientSecretEnc: string;
  readonly tokenKeyVersion: string;
}

/**
 * Encrypts a platform client's secret under the registration AAD for its
 * exact `issuer`, so a registration materialized from the client (stored
 * under the same issuer) carries a byte-identical copy that
 * `registrationConfig` decrypts unchanged.
 */
export function encryptPlatformClientSecret(
  issuer: string,
  secret: string,
): PlatformClientSecretEnvelope {
  const sealed = encryptSecret(secret, registrationAad(issuer));
  return {
    clientSecretEnc: sealed.envelope,
    tokenKeyVersion: sealed.keyVersion,
  };
}

/**
 * Serializes writes that copy a platform client's secret: materializing a
 * registration and replacing the secret take it in their transactions, so a
 * new registration never keeps a secret a concurrent rotation replaced.
 */
async function lockPlatformClient(
  tx: Prisma.TransactionClient,
  platformClientId: number,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mcp-platform-client:${platformClientId}`}, 0))`;
}

/**
 * A secret change a registration materialized from the platform client cannot
 * take: its server takes no client of the new kind (a public client once the
 * secret is cleared, say).
 */
export class PlatformClientSecretUnsupportedError extends Error {
  constructor() {
    super('unsupported_configuration');
    this.name = 'PlatformClientSecretUnsupportedError';
  }
}

function jsonObject(value: Prisma.JsonValue): Prisma.JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : null;
}

/**
 * In the caller's transaction, stores a new secret on a platform client (or
 * clears it with null) and the same envelope on every registration
 * materialized from it, so the next code exchange or refresh of any grant
 * sends the new secret. A registration whose token endpoint method depends on
 * whether there is a secret (a confidential client becoming public, or the
 * reverse) moves to the method its server takes for the new kind; when its
 * server takes none, nothing changes and this throws
 * {@link PlatformClientSecretUnsupportedError}.
 */
export async function replacePlatformClientSecret(
  tx: Prisma.TransactionClient,
  platformClientId: number,
  secret: string | null,
): Promise<void> {
  await lockPlatformClient(tx, platformClientId);
  const { issuer } = await tx.mcpPlatformOAuthClient.findUniqueOrThrow({
    where: { id: platformClientId },
    select: { issuer: true },
  });
  const envelope =
    secret === null
      ? { clientSecretEnc: null, tokenKeyVersion: null }
      : encryptPlatformClientSecret(issuer, secret);
  const registrations = await tx.mcpOAuthClientRegistration.findMany({
    where: { platformClientId },
    select: { id: true, authServerIssuer: true, metadata: true },
  });
  const methodChanges: Array<{ id: number; metadata: Prisma.JsonObject }> = [];
  for (const registration of registrations) {
    const stored = jsonObject(registration.metadata);
    const metadata =
      stored &&
      parseAuthorizationServerMetadata(stored, registration.authServerIssuer);
    if (!stored || !metadata) continue;
    const method = selectTokenEndpointAuthMethod(metadata, secret !== null);
    if (!method) throw new PlatformClientSecretUnsupportedError();
    if (stored.token_endpoint_auth_method !== method)
      methodChanges.push({
        id: registration.id,
        metadata: { ...stored, token_endpoint_auth_method: method },
      });
  }
  await tx.mcpPlatformOAuthClient.update({
    where: { id: platformClientId },
    data: { ...envelope, secretUpdatedAt: secret === null ? null : new Date() },
  });
  await tx.mcpOAuthClientRegistration.updateMany({
    where: { platformClientId },
    data: envelope,
  });
  for (const change of methodChanges)
    await tx.mcpOAuthClientRegistration.update({
      where: { id: change.id },
      data: { metadata: change.metadata },
    });
}

/**
 * The callbacks a platform client's provider may be asked for under
 * `publicBase`: the bare one (RFC 9207 servers) and the issuer-keyed one. The
 * operator registers whichever the provider needs with the provider's app.
 */
export function platformClientRedirectUris(
  publicBase: string,
  issuer: string,
): [bare: string, issuerKeyed: string] {
  return [
    mcpConnectionCallbackUrl(publicBase),
    mcpConnectionCallbackUrl(publicBase, issuerRedirectKey(issuer)),
  ];
}

function boundPlatformClients(
  entry: Pick<CuratedMcpServerEntry, 'key'>,
): Promise<McpPlatformOAuthClient[]> {
  return prisma.mcpPlatformOAuthClient.findMany({
    where: { active: true, serverKeys: { has: entry.key } },
  });
}

/**
 * Whether any active platform client is bound to a curated entry's key, at
 * whatever issuer. Only {@link findPlatformClient}, once discovery names the
 * issuer, says whether one signs in.
 */
export async function hasBoundPlatformClient(
  entry: Pick<CuratedMcpServerEntry, 'key'>,
): Promise<boolean> {
  return (await boundPlatformClients(entry)).length > 0;
}

/**
 * The active platform client a curated entry signs in with at `issuer`, if
 * any: bound to the entry's key and naming the same issuer as a URL. Custom
 * servers never match. The proxy forwards minted tokens to the connection's
 * server, so matching on the issuer alone would hand tokens minted for our
 * client to any server that names the same authorization server.
 */
export async function findPlatformClient(
  entry: Pick<CuratedMcpServerEntry, 'key'> | undefined,
  issuer: string,
): Promise<McpPlatformOAuthClient | null> {
  if (!entry) return null;
  const bound = await boundPlatformClients(entry);
  const matches = bound.filter((client): boolean =>
    isSameOAuthIssuer(client.issuer, issuer),
  );
  if (matches.length > 1) {
    // Issuers are unique as stored, not as URLs; refuse to pick one.
    log.error('MCP platform OAuth clients overlap for one server', {
      serverKey: entry.key,
      issuer: diagnosticUrl(issuer),
      platformClientIds: matches.map((client): number => client.id),
    });
    return null;
  }
  return matches[0] ?? null;
}

export type PlatformRegistrationOutcome =
  | { readonly registration: McpOAuthClientRegistration }
  | {
      readonly refusal:
        | 'untrusted_authorization_server'
        | 'unsupported_configuration';
    };

function refuse(
  client: Pick<McpPlatformOAuthClient, 'id' | 'issuer'>,
  refusal: 'untrusted_authorization_server' | 'unsupported_configuration',
): PlatformRegistrationOutcome {
  // Operators fix this on the platform client; no secret is logged.
  log.error('MCP platform OAuth client cannot sign in', {
    classification: refusal,
    platformClientId: client.id,
    issuer: diagnosticUrl(client.issuer),
  });
  return { refusal };
}

/**
 * The registration a sign-in with a platform client uses under `publicBase`.
 * One already materialized for either of its callbacks is reused without
 * discovery while it names the client's pinned endpoints. Otherwise
 * `discover` (the broker's own authorization-server discovery) must name
 * exactly those endpoints, and a row is created that copies the client's
 * secret envelope, stored under the client's issuer with no callback origin,
 * so it never occupies the shared dynamic-registration slot, and never
 * expires.
 */
export async function materializePlatformRegistration(
  client: McpPlatformOAuthClient,
  publicBase: string,
  discover: (issuer: string) => Promise<AuthorizationServerMetadata>,
): Promise<PlatformRegistrationOutcome> {
  const existing = await prisma.mcpOAuthClientRegistration.findFirst({
    where: {
      platformClientId: client.id,
      redirectUri: {
        in: platformClientRedirectUris(publicBase, client.issuer),
      },
    },
    orderBy: { id: 'desc' },
  });
  if (existing)
    return isPlatformRegistrationPinned(client, existing)
      ? { registration: existing }
      : refuse(client, 'untrusted_authorization_server');
  const metadata = await discover(client.issuer);
  const pins = (
    pinned: Pick<
      McpPlatformOAuthClient,
      'authorizationEndpoint' | 'tokenEndpoint'
    >,
  ): { authorizationUrl: string; tokenUrl: string } => ({
    authorizationUrl: pinned.authorizationEndpoint,
    tokenUrl: pinned.tokenEndpoint,
  });
  if (!namesPinnedEndpoints(pins(client), metadata))
    return refuse(client, 'untrusted_authorization_server');
  const redirectUri = callbackRedirectUri(publicBase, metadata);
  return prisma.$transaction(
    async (tx): Promise<PlatformRegistrationOutcome> => {
      await lockPlatformClient(tx, client.id);
      // Copy what the client holds now, under the lock a rotation takes.
      const current = await tx.mcpPlatformOAuthClient.findUnique({
        where: { id: client.id },
      });
      if (
        !current?.active ||
        current.issuer !== client.issuer ||
        !namesPinnedEndpoints(pins(current), metadata)
      )
        return refuse(client, 'untrusted_authorization_server');
      const winner = await tx.mcpOAuthClientRegistration.findUnique({
        where: {
          platformClientId_redirectUri: {
            platformClientId: current.id,
            redirectUri,
          },
        },
      });
      if (winner)
        return isPlatformRegistrationPinned(current, winner)
          ? { registration: winner }
          : refuse(current, 'untrusted_authorization_server');
      // A secret makes it a confidential client; without one it is public,
      // which needs a server that takes public clients.
      const method = selectTokenEndpointAuthMethod(
        metadata,
        current.clientSecretEnc !== null,
      );
      if (!method) return refuse(current, 'unsupported_configuration');
      return {
        registration: await tx.mcpOAuthClientRegistration.create({
          data: {
            authServerIssuer: current.issuer,
            redirectOrigin: null,
            source: 'PLATFORM',
            platformClientId: current.id,
            clientId: current.clientId,
            clientSecretEnc: current.clientSecretEnc,
            tokenKeyVersion: current.tokenKeyVersion,
            clientSecretExpiresAt: null,
            redirectUri,
            metadata: registrationMetadataJson(metadata, method),
          },
        }),
      };
    },
  );
}
