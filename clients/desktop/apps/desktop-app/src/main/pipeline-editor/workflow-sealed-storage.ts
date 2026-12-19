// Sealed storage for workflow assistant data (workflow assistant history
// plan, phase 01a). Records are AES-256-GCM envelopes under data keys that OS
// secure storage wraps; there is no plaintext fallback. The envelope itself
// lives in core-runtime; this module owns the key file.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  createWorkflowRecordSealer,
  isWorkflowSealedEnvelope,
  WORKFLOW_RECORD_KEY_BYTES as KEY_BYTES,
  WorkflowSealedStorageError,
  type WorkflowKeyPurpose,
  type WorkflowRecordAad,
  type WorkflowRecordSealer,
} from '@canopy/core-runtime/node/workflow/sealed-records';
import { writeFileAtomically } from '../lib/atomic-file';
import { getWorkflowVaultKeysFilePath } from '../lib/paths';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
  type SecretStoragePolicy,
} from '../lib/secure-storage-policy';
import { isErrnoException, isRecord } from '../lib/type-guards';

export {
  isWorkflowSealedEnvelope,
  WorkflowSealedStorageError,
  type WorkflowKeyPurpose,
  type WorkflowRecordAad,
  type WorkflowSealedStorageErrorCode,
} from '@canopy/core-runtime/node/workflow/sealed-records';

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

const KEY_FILE_VERSION = 1;

type WorkflowVaultKeys = Readonly<Record<WorkflowKeyPurpose, Buffer>>;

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
  let sealer: Promise<WorkflowRecordSealer> | null = null;
  const getSealer = (): Promise<WorkflowRecordSealer> => {
    if (sealer) return sealer;
    const loading = loadOrCreateKeys(
      options.keysFilePath,
      options.encryption,
    ).then(createWorkflowRecordSealer);
    sealer = loading;
    // A failure isn't cached: secure storage can become available later.
    loading.catch(() => {
      if (sealer === loading) sealer = null;
    });
    return loading;
  };

  const storage: WorkflowSealedStorage = {
    async seal(purpose, aad, plaintext) {
      return (await getSealer()).seal(purpose, aad, plaintext);
    },

    async open(purpose, aad, envelope) {
      // Checked first, so a bad envelope never touches the key file.
      if (!isWorkflowSealedEnvelope(envelope)) {
        throw new WorkflowSealedStorageError('envelope_invalid');
      }
      return (await getSealer()).open(purpose, aad, envelope);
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
