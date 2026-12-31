import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  resolveLegacyDataRootFilePaths,
  resolveSecureDataDir,
} from '@canopy/core-runtime/node/secure-data-dir';
import {
  isLegacyModelGatewayAccountRecord as isStoredAccountRecord,
  legacyPatCiphertextGeneration,
  type LegacyModelGatewayAccountRecord as StoredAccountRecord,
} from '@canopy/core-runtime/node/vault';
import { MODEL_GATEWAY_DOCUMENT_MAX_BYTES } from '@canopy/protocol/canopy-core';
import { isMissingFileError } from './fs-utils';
import {
  readLocalModelGatewaySeedFields,
  type StoredCredential,
} from './local-model-gateway-store';
import { getDataDir } from './paths';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
} from './secure-storage-policy';

export type ModelGatewaySeedRefusal =
  | 'unreadable'
  | 'retryable'
  | 'newerVersion'
  | 'tooLarge';

export type ModelGatewaySeedRead =
  | {
      readonly kind: 'seed';
      readonly material: string;
      readonly generation: string;
    }
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused'; readonly reason: ModelGatewaySeedRefusal };

export interface ModelGatewaySeedSource {
  readonly paths?: readonly string[];
  readonly decrypt?: (ciphertext: Buffer) => string;
}

const ACCOUNT_FILE = 'model-gateway-credentials.json';
const DEVICE_FILE = 'local-model-gateway.json';

function accountPaths(): readonly string[] {
  return resolveLegacyDataRootFilePaths({
    dataRoot: getDataDir(),
    environment: process.env,
    fileName: ACCOUNT_FILE,
  });
}

function devicePaths(): readonly string[] {
  return [
    join(
      resolveSecureDataDir({ dataRoot: getDataDir(), environment: process.env })
        .path,
      DEVICE_FILE,
    ),
  ];
}

function defaultDecrypt(ciphertext: Buffer): string {
  return getSecretStoragePolicy().decrypt(ciphertext);
}

const UNREADABLE = Object.freeze({
  kind: 'refused',
  reason: 'unreadable',
} as const);
const RETRYABLE = Object.freeze({
  kind: 'refused',
  reason: 'retryable',
} as const);
const NEWER_VERSION = Object.freeze({
  kind: 'refused',
  reason: 'newerVersion',
} as const);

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

function decryptKey(
  decrypt: (ciphertext: Buffer) => string,
  encryptedApiKeyBase64: string,
):
  | { readonly kind: 'key'; readonly apiKey: string }
  | { readonly kind: 'skip' }
  | { readonly kind: 'retry' } {
  try {
    return {
      kind: 'key',
      apiKey: decrypt(Buffer.from(encryptedApiKeyBase64, 'base64')),
    };
  } catch (error) {
    return getSecureStorageFailure(error)?.retryable === false
      ? { kind: 'skip' }
      : { kind: 'retry' };
  }
}

function seedOf(material: string, bytes: Buffer): ModelGatewaySeedRead {
  return Buffer.byteLength(material, 'utf8') > MODEL_GATEWAY_DOCUMENT_MAX_BYTES
    ? { kind: 'refused', reason: 'tooLarge' }
    : {
        kind: 'seed',
        material,
        generation: legacyPatCiphertextGeneration(bytes),
      };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function accountRecord(
  record: StoredAccountRecord,
  apiKey: string,
): Record<string, unknown> {
  return {
    accountId: record.accountId,
    organizationId: record.organizationId,
    apiKey,
    baseUrlAtSave: record.baseUrlAtSave,
    updatedAt: record.updatedAt,
    ...(record.lastValidatedAt === undefined
      ? {}
      : { lastValidatedAt: record.lastValidatedAt }),
    ...(record.validated === undefined ? {} : { validated: record.validated }),
    ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
    ...(record.gatewayId === undefined ? {} : { gatewayId: record.gatewayId }),
  };
}

const EMPTY_ACCOUNT_DOCUMENT = JSON.stringify({ version: 2, records: {} });

export async function readAccountModelGatewaySeed(
  source: ModelGatewaySeedSource = {},
): Promise<ModelGatewaySeedRead> {
  const bytes = await readFirst(source.paths ?? accountPaths());
  if (bytes === null) return { kind: 'absent' };
  if (bytes === 'unreadable') return UNREADABLE;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return seedOf(EMPTY_ACCOUNT_DOCUMENT, bytes);
  }
  if (
    isRecord(parsed) &&
    typeof parsed.version === 'number' &&
    parsed.version > 2
  )
    return NEWER_VERSION;
  if (!isRecord(parsed) || parsed.version !== 2 || !isRecord(parsed.records))
    return seedOf(EMPTY_ACCOUNT_DOCUMENT, bytes);
  const entries = Object.entries(parsed.records);
  const stored: (readonly [string, StoredAccountRecord])[] = [];
  for (const [key, record] of entries) {
    if (!isStoredAccountRecord(record))
      return seedOf(EMPTY_ACCOUNT_DOCUMENT, bytes);
    stored.push([key, record]);
  }
  const decrypt = source.decrypt ?? defaultDecrypt;
  const records = new Map<string, Record<string, unknown>>();
  for (const [key, record] of stored) {
    const decrypted = decryptKey(decrypt, record.encryptedApiKeyBase64);
    if (decrypted.kind === 'retry') return RETRYABLE;
    if (decrypted.kind === 'skip') continue;
    records.set(key, accountRecord(record, decrypted.apiKey));
  }
  return seedOf(
    JSON.stringify({ version: 2, records: Object.fromEntries(records) }),
    bytes,
  );
}

function deviceCredential(
  credential: StoredCredential,
  apiKey: string,
): Record<string, unknown> {
  return {
    apiKey,
    baseUrlAtSave: credential.baseUrlAtSave,
    updatedAt: credential.updatedAt,
    ...(credential.lastValidatedAt === undefined
      ? {}
      : { lastValidatedAt: credential.lastValidatedAt }),
    ...(credential.validated === undefined
      ? {}
      : { validated: credential.validated }),
    ...(credential.lastError === undefined
      ? {}
      : { lastError: credential.lastError }),
  };
}

function newerVersion(raw: string, current: number): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return (
      isRecord(parsed) &&
      typeof parsed.version === 'number' &&
      parsed.version > current
    );
  } catch {
    return false;
  }
}

export async function readDeviceModelGatewaySeed(
  source: ModelGatewaySeedSource = {},
): Promise<ModelGatewaySeedRead> {
  const bytes = await readFirst(source.paths ?? devicePaths());
  if (bytes === null) return { kind: 'absent' };
  if (bytes === 'unreadable') return UNREADABLE;
  const raw = bytes.toString('utf8');
  if (newerVersion(raw, 1)) return NEWER_VERSION;
  const fields = readLocalModelGatewaySeedFields(raw);
  if (fields.kind === 'corrupt')
    return seedOf(
      JSON.stringify({
        version: 1,
        organizationId: fields.organizationId,
        credentials: {},
        conflictNotices: {},
        keptAccountGateway: {},
      }),
      bytes,
    );
  const decrypt = source.decrypt ?? defaultDecrypt;
  const credentials = new Map<string, Record<string, unknown>>();
  for (const [endpoint, credential] of fields.credentials) {
    const decrypted = decryptKey(decrypt, credential.encryptedApiKeyBase64);
    if (decrypted.kind === 'retry') return RETRYABLE;
    if (decrypted.kind === 'skip' || decrypted.apiKey === '') continue;
    credentials.set(endpoint, deviceCredential(credential, decrypted.apiKey));
  }
  return seedOf(
    JSON.stringify({
      version: 1,
      organizationId: fields.organizationId,
      ...(fields.config === undefined ? {} : { config: fields.config }),
      credentials: Object.fromEntries(credentials),
      conflictNotices: fields.conflictNotices,
      keptAccountGateway: fields.keptAccountGateway,
    }),
    bytes,
  );
}
