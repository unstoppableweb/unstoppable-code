// Sealed storage for workflow assistant data (workflow assistant history
// plan, phase 01a). Records are AES-256-GCM envelopes under data keys that OS
// secure storage wraps; there is no plaintext fallback.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import { writeFileAtomically } from '../lib/atomic-file';
import { getWorkflowVaultKeysFilePath } from '../lib/paths';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
  type SecretStoragePolicy,
} from '../lib/secure-storage-policy';
import { isErrnoException, isRecord } from '../lib/type-guards';

/** Each purpose has its own key, so one key never seals two kinds of record. */
export type WorkflowKeyPurpose = 'transcript' | 'attachment' | 'metadata';

/**
 * Authenticated, unencrypted context. Holds only identifiers a reader knows
 * before it opens the record; `purpose` names the record kind.
 */
export interface WorkflowRecordAad {
  readonly purpose: string;
  readonly [field: string]: string | number;
}

export type WorkflowSealedStorageErrorCode =
  | 'secure_storage_unavailable'
  | 'key_file_invalid'
  | 'envelope_invalid'
  | 'authentication_failed';

/** Carries no plaintext and no key material. */
export class WorkflowSealedStorageError extends Error {
  readonly code: WorkflowSealedStorageErrorCode;
  readonly secureStorageFailure: SecureStorageFailure | null;

  constructor(
    code: WorkflowSealedStorageErrorCode,
    secureStorageFailure: SecureStorageFailure | null = null,
  ) {
    super(`Workflow sealed storage failed: ${code}`);
    this.name = 'WorkflowSealedStorageError';
    this.code = code;
    this.secureStorageFailure = secureStorageFailure;
  }
}

/** The OS secure storage operations the key file needs. */
export type WorkflowVaultEncryptionPort = Pick<
  SecretStoragePolicy,
  'assertCanRead' | 'assertCanWrite' | 'encrypt' | 'decrypt'
>;

export interface WorkflowSealedStorage {
  seal(
    purpose: WorkflowKeyPurpose,
    aad: WorkflowRecordAad,
    plaintext: Uint8Array | string,
  ): Promise<Buffer>;
  open(
    purpose: WorkflowKeyPurpose,
    aad: WorkflowRecordAad,
    envelope: Uint8Array,
  ): Promise<Buffer>;
}

// `CWF1` plus a NUL, so no text reader mistakes an envelope for a document.
const MAGIC = Buffer.from('CWF1\0', 'latin1');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const CIPHER = 'aes-256-gcm';
const AAD_VERSION = 1;
const KEY_FILE_VERSION = 1;

type WorkflowVaultKeys = Readonly<Record<WorkflowKeyPurpose, Buffer>>;

/** True when `bytes` starts like a sealed workflow envelope. */
export function isWorkflowSealedEnvelope(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= MAGIC.byteLength + IV_BYTES + TAG_BYTES &&
    MAGIC.equals(bytes.subarray(0, MAGIC.byteLength))
  );
}

/** Sorted keys, so the same context always authenticates the same bytes. */
function encodeAad(aad: WorkflowRecordAad): Buffer {
  const fields: Record<string, string | number> = {
    ...aad,
    version: AAD_VERSION,
  };
  const ordered = Object.keys(fields)
    .sort()
    .map((key) => [key, fields[key]]);
  return Buffer.from(JSON.stringify(ordered), 'utf8');
}

function secureStorageError(error: unknown): WorkflowSealedStorageError {
  return new WorkflowSealedStorageError(
    'secure_storage_unavailable',
    getSecureStorageFailure(error),
  );
}

function decodeKey(value: unknown): Buffer | null {
  if (typeof value !== 'string') return null;
  const key = Buffer.from(value, 'base64');
  return key.byteLength === KEY_BYTES && key.toString('base64') === value
    ? key
    : null;
}

function parseKeyFile(text: string): WorkflowVaultKeys {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new WorkflowSealedStorageError('key_file_invalid');
  }
  if (!isRecord(parsed) || parsed.version !== KEY_FILE_VERSION) {
    throw new WorkflowSealedStorageError('key_file_invalid');
  }
  const transcript = decodeKey(parsed.transcriptDekBase64);
  const attachment = decodeKey(parsed.attachmentDekBase64);
  const metadata = decodeKey(parsed.metadataDekBase64);
  if (!transcript || !attachment || !metadata) {
    throw new WorkflowSealedStorageError('key_file_invalid');
  }
  return Object.freeze({ transcript, attachment, metadata });
}

function newKeyFileText(): string {
  return JSON.stringify({
    version: KEY_FILE_VERSION,
    transcriptDekBase64: randomBytes(KEY_BYTES).toString('base64'),
    attachmentDekBase64: randomBytes(KEY_BYTES).toString('base64'),
    metadataDekBase64: randomBytes(KEY_BYTES).toString('base64'),
  });
}

async function readKeyFile(
  keysFilePath: string,
  encryption: WorkflowVaultEncryptionPort,
): Promise<WorkflowVaultKeys | null> {
  let wrapped: Buffer;
  try {
    wrapped = await readFile(keysFilePath);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
  let text: string;
  try {
    encryption.assertCanRead();
    text = encryption.decrypt(wrapped);
  } catch (error) {
    throw secureStorageError(error);
  }
  return parseKeyFile(text);
}

/**
 * Reads the key file, creating it on first use. An existing key file is never
 * replaced: losing it would make every sealed record unreadable.
 */
async function loadOrCreateKeys(
  keysFilePath: string,
  encryption: WorkflowVaultEncryptionPort,
): Promise<WorkflowVaultKeys> {
  const existing = await readKeyFile(keysFilePath, encryption);
  if (existing) return existing;
  const text = newKeyFileText();
  let wrapped: Buffer;
  try {
    encryption.assertCanWrite();
    wrapped = encryption.encrypt(text);
  } catch (error) {
    throw secureStorageError(error);
  }
  await mkdir(dirname(keysFilePath), { recursive: true });
  try {
    await writeFileAtomically(keysFilePath, wrapped, {
      overwrite: false,
      durable: true,
      mode: 0o600,
    });
  } catch (error) {
    // Another writer installed a key file first; its keys are the real ones.
    if (isErrnoException(error) && error.code === 'EEXIST') {
      const installed = await readKeyFile(keysFilePath, encryption);
      if (installed) return installed;
    }
    throw error;
  }
  return parseKeyFile(text);
}

export function createWorkflowSealedStorage(options: {
  keysFilePath: string;
  encryption: WorkflowVaultEncryptionPort;
}): WorkflowSealedStorage {
  let keys: Promise<WorkflowVaultKeys> | null = null;
  const getKeys = (): Promise<WorkflowVaultKeys> => {
    if (keys) return keys;
    const loading = loadOrCreateKeys(options.keysFilePath, options.encryption);
    keys = loading;
    // A failure isn't cached: secure storage can become available later.
    loading.catch(() => {
      if (keys === loading) keys = null;
    });
    return loading;
  };

  const storage: WorkflowSealedStorage = {
    async seal(purpose, aad, plaintext) {
      const key = (await getKeys())[purpose];
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(CIPHER, key, iv, {
        authTagLength: TAG_BYTES,
      });
      cipher.setAAD(encodeAad(aad));
      const ciphertext = Buffer.concat([
        cipher.update(
          typeof plaintext === 'string'
            ? Buffer.from(plaintext, 'utf8')
            : plaintext,
        ),
        cipher.final(),
      ]);
      return Buffer.concat([MAGIC, iv, ciphertext, cipher.getAuthTag()]);
    },

    async open(purpose, aad, envelope) {
      if (!isWorkflowSealedEnvelope(envelope)) {
        throw new WorkflowSealedStorageError('envelope_invalid');
      }
      const key = (await getKeys())[purpose];
      const bytes = Buffer.from(
        envelope.buffer,
        envelope.byteOffset,
        envelope.byteLength,
      );
      const iv = bytes.subarray(MAGIC.byteLength, MAGIC.byteLength + IV_BYTES);
      const tag = bytes.subarray(bytes.byteLength - TAG_BYTES);
      const ciphertext = bytes.subarray(
        MAGIC.byteLength + IV_BYTES,
        bytes.byteLength - TAG_BYTES,
      );
      const decipher = createDecipheriv(CIPHER, key, iv, {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(encodeAad(aad));
      decipher.setAuthTag(tag);
      try {
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      } catch {
        throw new WorkflowSealedStorageError('authentication_failed');
      }
    },
  };
  return Object.freeze(storage);
}

const sealedStorageByKeysFile = new Map<string, WorkflowSealedStorage>();

/** The app's sealed storage, keyed on the current data directory. */
export function getWorkflowSealedStorage(): WorkflowSealedStorage {
  const keysFilePath = getWorkflowVaultKeysFilePath();
  let storage = sealedStorageByKeysFile.get(keysFilePath);
  if (!storage) {
    storage = createWorkflowSealedStorage({
      keysFilePath,
      encryption: getSecretStoragePolicy(),
    });
    sealedStorageByKeysFile.set(keysFilePath, storage);
  }
  return storage;
}
