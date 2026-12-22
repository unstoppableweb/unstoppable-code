import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  resolveLegacyDataRootFilePaths,
  resolveSecureDataDir,
} from '@canopy/core-runtime/node/secure-data-dir';
import { legacyPatCiphertextGeneration } from '@canopy/core-runtime/node/vault';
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

/*
 * CAN-10598 (G-2b): main's read-only seed readers for the daemon's two AI
 * gateway families, as `linear-token-seed.ts` reads Linear's: nothing is
 * renamed, migrated or deleted, and only the files on the daemon's own
 * lookup paths are read (never a `.v1-backup-*` copy), so the generation is
 * the hash of exactly the bytes the daemon fences the seed to.
 *
 * A seed is create-only and can't be undone, so a reader seeds only what
 * main's own read would show for good. A record whose ciphertext can never
 * decrypt (`retryable: false`) is left out; any retryable failure (a locked
 * or denied keychain looks the same as bad ciphertext until classified), an
 * unreadable file, or a newer writer's version means no seed, and the next
 * attach or `notSeeded` retry reads again.
 */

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

/** Test seams; production reads the daemon's paths with main's safeStorage. */
export interface ModelGatewaySeedSource {
  /** The daemon's lookup order: the first file that exists is the seed's. */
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

/** The first file on `paths`; a read error stops the lookup, as the daemon's does. */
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

/** `key`, `skip` for a ciphertext that never decrypts, or `retry`. */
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
    // Only bad ciphertext under a working keychain is final; an
    // unclassified throw is not known to be.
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

const optionalString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

interface StoredAccountRecord {
  readonly accountId: string;
  readonly organizationId: string;
  readonly encryptedApiKeyBase64: string;
  readonly baseUrlAtSave: string;
  readonly updatedAt: string;
  readonly lastValidatedAt?: string;
  readonly validated?: boolean;
  readonly lastError?: string;
  readonly gatewayId?: string;
}

/** Main's account record shape (`model-gateway-credential-store.ts`). */
function isStoredAccountRecord(value: unknown): value is StoredAccountRecord {
  return (
    isRecord(value) &&
    typeof value.accountId === 'string' &&
    typeof value.organizationId === 'string' &&
    typeof value.encryptedApiKeyBase64 === 'string' &&
    typeof value.baseUrlAtSave === 'string' &&
    typeof value.updatedAt === 'string' &&
    optionalString(value.lastValidatedAt) &&
    (value.validated === undefined || typeof value.validated === 'boolean') &&
    optionalString(value.lastError) &&
    optionalString(value.gatewayId)
  );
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

/** Main's ownerless v1 file, or one it can't parse: nothing it would show. */
const EMPTY_ACCOUNT_DOCUMENT = JSON.stringify({ version: 2, records: {} });

/**
 * The `model-gateway` family's seed: main's v2 file with each key decrypted.
 * A v1 or corrupt file seeds an empty document fenced to its bytes, as main
 * shows none of its keys; a version above 2 is a newer writer's, never seeded.
 */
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
    // The caught message is discarded: a JSON.parse message can echo bytes.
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
    // Main reads one malformed record as a corrupt file.
    if (!isStoredAccountRecord(record))
      return seedOf(EMPTY_ACCOUNT_DOCUMENT, bytes);
    stored.push([key, record]);
  }
  const decrypt = source.decrypt ?? defaultDecrypt;
  // A Map, so a slot key named `__proto__` stays an own entry.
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

/** Whether the file names a version above `current`: a newer writer's. */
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

/**
 * The `local-model-gateway` family's seed: the device file as main reads it,
 * each key decrypted. A corrupt file seeds an empty document under the
 * organization id main salvages (`local-model-gateway-store.ts`), never
 * setting the file aside; a version above 1 is a newer writer's, never seeded.
 */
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
    // A blank key is no key, and the daemon's document refuses one.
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
