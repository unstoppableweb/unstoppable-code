import { readFile } from 'node:fs/promises';
import { resolveLegacyDataRootFilePaths } from '@canopy/core-runtime/node/secure-data-dir';
import {
  legacyPatCiphertextGeneration,
  MCP_OAUTH_TOKENS_FAMILY_ROW,
  MCP_OAUTH_TOKENS_FILE,
} from '@canopy/core-runtime/node/vault';
import { VAULT_FAMILY_SEED_KEY_MAX_LENGTH } from '@canopy/protocol/canopy-core';
import { isTokenEndpointAuthMethod } from '@canopy/mcp-oauth-core';
import { isMissingFileError } from '../lib/fs-utils';
import { getDataDir } from '../lib/paths';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
} from '../lib/secure-storage-policy';

export type McpOAuthTokenSeedRefusal =
  | 'unreadable'
  | 'retryable'
  | 'newerVersion'
  | 'tooLarge';

export type McpOAuthTokenSeedRead =
  | {
      readonly kind: 'seed';
      readonly material: string;
      readonly generation: string;
    }
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused'; readonly reason: McpOAuthTokenSeedRefusal };

export interface McpOAuthTokenSeedSource {
  readonly paths?: readonly string[];
  readonly decrypt?: (ciphertext: Buffer) => string;
}

function tokenFilePaths(): readonly string[] {
  return resolveLegacyDataRootFilePaths({
    dataRoot: getDataDir(),
    environment: process.env,
    fileName: MCP_OAUTH_TOKENS_FILE,
  });
}

function defaultDecrypt(ciphertext: Buffer): string {
  return getSecretStoragePolicy().decrypt(ciphertext);
}

async function readFirst(
  paths: readonly string[],
): Promise<Buffer | null | 'unreadable'> {
  for (const path of paths) {
    try {
      return await readFile(path);
    } catch (error) {
      if (!isMissingFileError(error)) return 'unreadable';
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const optionalString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

interface StoredRecord {
  readonly serverId: string;
  readonly configId: string;
  readonly encryptedAccessTokenBase64: string;
  readonly encryptedRefreshTokenBase64?: string;
  readonly upstreamUrl?: string;
  readonly clientId?: string;
  readonly authorizationUrl?: string;
  readonly tokenUrl?: string;
  readonly tokenUrlRequiresPublicAddress?: boolean;
  readonly tokenEndpointAuthMethod?: string;
  readonly resource?: string;
  readonly tokenType: string;
  readonly scope?: string;
  readonly expiresAt?: string;
  readonly updatedAt: string;
  readonly lastError?: string;
}

function isStoredRecord(value: unknown): value is StoredRecord {
  return (
    isRecord(value) &&
    typeof value.serverId === 'string' &&
    typeof value.configId === 'string' &&
    typeof value.encryptedAccessTokenBase64 === 'string' &&
    optionalString(value.encryptedRefreshTokenBase64) &&
    optionalString(value.upstreamUrl) &&
    optionalString(value.clientId) &&
    optionalString(value.authorizationUrl) &&
    optionalString(value.tokenUrl) &&
    (value.tokenUrlRequiresPublicAddress === undefined ||
      typeof value.tokenUrlRequiresPublicAddress === 'boolean') &&
    (value.tokenEndpointAuthMethod === undefined ||
      isTokenEndpointAuthMethod(value.tokenEndpointAuthMethod)) &&
    optionalString(value.resource) &&
    typeof value.tokenType === 'string' &&
    optionalString(value.scope) &&
    optionalString(value.expiresAt) &&
    typeof value.updatedAt === 'string' &&
    optionalString(value.lastError)
  );
}

type Decrypted =
  | { readonly kind: 'value'; readonly value: string }
  | { readonly kind: 'skip' }
  | { readonly kind: 'retry' };

function decryptField(
  decrypt: (ciphertext: Buffer) => string,
  base64: string,
): Decrypted {
  try {
    return { kind: 'value', value: decrypt(Buffer.from(base64, 'base64')) };
  } catch (error) {
    return getSecureStorageFailure(error)?.retryable === false
      ? { kind: 'skip' }
      : { kind: 'retry' };
  }
}

function seedRecord(
  record: StoredRecord,
  accessToken: string,
  refreshToken: string | undefined,
): Record<string, unknown> {
  const optional = {
    refreshToken,
    upstreamUrl: record.upstreamUrl,
    clientId: record.clientId,
    authorizationUrl: record.authorizationUrl,
    tokenUrl: record.tokenUrl,
    tokenUrlRequiresPublicAddress: record.tokenUrlRequiresPublicAddress,
    tokenEndpointAuthMethod: record.tokenEndpointAuthMethod,
    resource: record.resource,
    scope: record.scope,
    expiresAt: record.expiresAt,
    lastError: record.lastError,
  };
  return {
    serverId: record.serverId,
    configId: record.configId,
    accessToken,
    tokenType: record.tokenType,
    updatedAt: record.updatedAt,
    ...Object.fromEntries(
      Object.entries(optional).filter(([, value]) => value !== undefined),
    ),
  };
}

function seedOf(
  records: ReadonlyMap<string, Record<string, unknown>>,
  bytes: Buffer,
): McpOAuthTokenSeedRead {
  const material = JSON.stringify({
    version: 1,
    records: Object.fromEntries(records),
  });
  return Buffer.byteLength(material, 'utf8') >
    MCP_OAUTH_TOKENS_FAMILY_ROW.maxBytes
    ? { kind: 'refused', reason: 'tooLarge' }
    : {
        kind: 'seed',
        material,
        generation: legacyPatCiphertextGeneration(bytes),
      };
}

const NO_RECORDS: ReadonlyMap<string, Record<string, unknown>> = new Map();

export async function readMcpOAuthTokenSeed(
  source: McpOAuthTokenSeedSource = {},
): Promise<McpOAuthTokenSeedRead> {
  const bytes = await readFirst(source.paths ?? tokenFilePaths());
  if (bytes === null) return { kind: 'absent' };
  if (bytes === 'unreadable') return { kind: 'refused', reason: 'unreadable' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return seedOf(NO_RECORDS, bytes);
  }
  if (
    isRecord(parsed) &&
    typeof parsed.version === 'number' &&
    parsed.version > 1
  )
    return { kind: 'refused', reason: 'newerVersion' };
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.records))
    return seedOf(NO_RECORDS, bytes);
  const stored: (readonly [string, StoredRecord])[] = [];
  for (const [key, record] of Object.entries(parsed.records)) {
    if (!isStoredRecord(record)) return seedOf(NO_RECORDS, bytes);
    stored.push([key, record]);
  }
  const decrypt = source.decrypt ?? defaultDecrypt;
  const records = new Map<string, Record<string, unknown>>();
  for (const [key, record] of stored) {
    if (
      key !== `${record.serverId}:${record.configId}` ||
      key.length > VAULT_FAMILY_SEED_KEY_MAX_LENGTH
    )
      continue;
    const access = decryptField(decrypt, record.encryptedAccessTokenBase64);
    const refresh = record.encryptedRefreshTokenBase64
      ? decryptField(decrypt, record.encryptedRefreshTokenBase64)
      : undefined;
    if (access.kind === 'retry' || refresh?.kind === 'retry')
      return { kind: 'refused', reason: 'retryable' };
    if (access.kind === 'skip' || refresh?.kind === 'skip') continue;
    records.set(key, seedRecord(record, access.value, refresh?.value));
  }
  return seedOf(records, bytes);
}
