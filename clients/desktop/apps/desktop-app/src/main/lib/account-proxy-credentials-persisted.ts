import { readFile } from 'node:fs/promises';
import {
  ACCOUNT_PROXY_KEYS_FAMILY_ROW,
  encodeAccountProxyKeys,
  isAccountProxyKeyRejection,
  legacyPatCiphertextGeneration,
  type AccountProxyConnectionKeys,
  type AccountProxyKeyRejectionRecord,
} from '@canopy/core-runtime/node/vault';
import { isMissingFileError } from './fs-utils';
import { getAccountProxyCredentialStorePath } from './paths';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
} from './secure-storage-policy';
import { isRecord } from './type-guards';

export type AccountProxyKeyRejection = AccountProxyKeyRejectionRecord;

export interface StoredRecord {
  readonly encryptedManagementKeyBase64: string;
  readonly encryptedClientKeyBase64?: string;
  readonly keyRejection?: AccountProxyKeyRejection;
  readonly updatedAt: string;
}

export interface StoredFile {
  readonly version: 1;
  readonly records: Record<string, StoredRecord>;
}

function isStoredRecord(value: unknown): value is StoredRecord {
  return (
    isRecord(value) &&
    typeof value.encryptedManagementKeyBase64 === 'string' &&
    (value.encryptedClientKeyBase64 === undefined ||
      typeof value.encryptedClientKeyBase64 === 'string') &&
    (value.keyRejection === undefined ||
      isAccountProxyKeyRejection(value.keyRejection)) &&
    typeof value.updatedAt === 'string'
  );
}

export async function readStoredAccountProxyFile(): Promise<Buffer | null> {
  try {
    return await readFile(getAccountProxyCredentialStorePath());
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

export function parseStoredAccountProxyFile(bytes: Buffer): StoredFile {
  const parsed: unknown = JSON.parse(bytes.toString('utf8'));
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.records))
    throw new Error('Invalid account proxy credential store');
  const records: Record<string, StoredRecord> = {};
  for (const [key, value] of Object.entries(parsed.records)) {
    if (!isStoredRecord(value))
      throw new Error('Invalid account proxy credential record');
    records[key] = value;
  }
  return { version: 1, records };
}

export type AccountProxyKeysSeedRead =
  | {
      readonly kind: 'seed';
      readonly material: string;
      readonly generation: string;
    }
  | { readonly kind: 'absent' }
  | {
      readonly kind: 'refused';
      readonly reason: 'unreadable' | 'retryable' | 'tooLarge';
    };

export async function readAccountProxyKeysSeed(
  decrypt: (ciphertext: Buffer) => string = (ciphertext) =>
    getSecretStoragePolicy().decrypt(ciphertext),
): Promise<AccountProxyKeysSeedRead> {
  let bytes: Buffer | null;
  let stored: StoredFile;
  try {
    bytes = await readStoredAccountProxyFile();
    if (!bytes) return { kind: 'absent' };
    stored = parseStoredAccountProxyFile(bytes);
  } catch {
    return { kind: 'refused', reason: 'unreadable' };
  }
  const keys = new Map<string, AccountProxyConnectionKeys>();
  try {
    for (const [connectionId, record] of Object.entries(stored.records))
      keys.set(connectionId, {
        managementKey: decrypt(
          Buffer.from(record.encryptedManagementKeyBase64, 'base64'),
        ),
        clientKey: record.encryptedClientKeyBase64
          ? decrypt(Buffer.from(record.encryptedClientKeyBase64, 'base64'))
          : null,
        keyRejection: record.keyRejection ?? null,
      });
  } catch (error) {
    return {
      kind: 'refused',
      reason:
        getSecureStorageFailure(error)?.retryable === false
          ? 'unreadable'
          : 'retryable',
    };
  }
  const material = encodeAccountProxyKeys(keys);
  return Buffer.byteLength(material, 'utf8') >
    ACCOUNT_PROXY_KEYS_FAMILY_ROW.maxBytes
    ? { kind: 'refused', reason: 'tooLarge' }
    : {
        kind: 'seed',
        material,
        generation: legacyPatCiphertextGeneration(bytes),
      };
}
