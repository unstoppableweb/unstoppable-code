import { isIP } from 'node:net';
import { OAuthClientKind } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  isValidRegisteredRedirectUri,
  type ResolvedOAuthClient,
} from './client-resolution-contract';

export type PreRegisteredClient = {
  clientId: string;
  displayName: string;
  domain: string;
  redirectUris: readonly string[];
  ownedHttpsRedirectUris: readonly string[];
  textContentCompatibility?: true;
};

export function assertValidPreRegisteredClients(
  clients: readonly PreRegisteredClient[],
): void {
  const seen = new Set<string>();
  for (const client of clients) {
    if (seen.has(client.clientId)) {
      throw new Error(`Duplicate pre-registered client ${client.clientId}`);
    }
    seen.add(client.clientId);
    if (/^https?:/i.test(client.clientId)) {
      throw new Error('A pre-registered client ID must not be a URL');
    }
    if (client.clientId.toLowerCase().startsWith('canopy:')) {
      throw new Error('A pre-registered client ID must not use canopy:');
    }
    for (const uri of client.redirectUris) {
      if (!isValidRegisteredRedirectUri(uri)) {
        throw new Error(`Invalid redirect URI for ${client.clientId}`);
      }
    }
    for (const uri of client.ownedHttpsRedirectUris) {
      const url = URL.canParse(uri) ? new URL(uri) : null;
      const host = url?.hostname.replace(/^\[|\]$/g, '') ?? '';
      if (
        url === null ||
        !client.redirectUris.includes(uri) ||
        url.protocol !== 'https:' ||
        url.username !== '' ||
        url.password !== '' ||
        url.hash !== '' ||
        isIP(host) !== 0 ||
        host === 'localhost' ||
        !isValidRegisteredRedirectUri(uri)
      ) {
        throw new Error(`Invalid owned HTTPS callback for ${client.clientId}`);
      }
    }
  }
}

export const PRE_REGISTERED_CLIENTS: readonly PreRegisteredClient[] = [
  {
    clientId: 'cursor',
    displayName: 'Cursor',
    domain: 'cursor.com',
    redirectUris: [
      'https://www.cursor.com/agents/mcp/oauth/callback',
      'http://localhost:8787/callback',
    ],
    ownedHttpsRedirectUris: [
      'https://www.cursor.com/agents/mcp/oauth/callback',
    ],
    textContentCompatibility: true,
  },
  {
    clientId: 'meta-muse',
    displayName: 'Meta Muse',
    domain: 'meta.ai',
    redirectUris: ['https://agent.meta.ai/api/hatch/oauth/callback'],
    ownedHttpsRedirectUris: ['https://agent.meta.ai/api/hatch/oauth/callback'],
  },
];

assertValidPreRegisteredClients(PRE_REGISTERED_CLIENTS);

export function findPreRegisteredClient(
  clientId: string,
): PreRegisteredClient | null {
  return (
    PRE_REGISTERED_CLIENTS.find((client) => client.clientId === clientId) ??
    null
  );
}

export function textContentCompatibilityEnabled(
  choice: boolean | undefined,
  clientId: string,
): boolean {
  return (
    choice ??
    findPreRegisteredClient(clientId)?.textContentCompatibility === true
  );
}

export async function ensurePreRegisteredClient(
  entry: PreRegisteredClient,
): Promise<ResolvedOAuthClient | null> {
  const fields = {
    kind: OAuthClientKind.PRE_REGISTERED,
    displayName: entry.displayName,
    domain: entry.domain,
    redirectUris: [...entry.redirectUris],
    ownedHttpsRedirectUris: [...entry.ownedHttpsRedirectUris],
  };
  const row = await prisma.oAuthClient.upsert({
    where: { clientId: entry.clientId },
    create: { clientId: entry.clientId, ...fields, isEnabled: true },
    update: fields,
  });
  if (!row.isEnabled) return null;
  return {
    oauthClientId: row.id,
    clientId: row.clientId,
    kind: 'pre_registered',
    displayName: row.displayName,
    domain: row.domain,
    redirectUris: row.redirectUris,
    ownedHttpsRedirectUris: row.ownedHttpsRedirectUris,
    recognizedClient: true,
    metadataDocumentHost: null,
  };
}
