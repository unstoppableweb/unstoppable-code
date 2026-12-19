// Sealed storage for workflow assistant data (workflow assistant history
// plan, phase 01a). Records are AES-256-GCM envelopes under data keys that OS
// secure storage wraps; there is no plaintext fallback. The envelope itself
// lives in core-runtime; this module owns the key file.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  createWorkflowRecordSealer,
  decodeWorkflowRecordKeyDocument,
  encodeWorkflowRecordKeyDocument,
  isWorkflowSealedEnvelope,
  WORKFLOW_RECORD_KEY_BYTES as KEY_BYTES,
  WorkflowSealedStorageError,
  type WorkflowKeyPurpose,
  type WorkflowRecordAad,
  type WorkflowRecordKeyBuffers,
  type WorkflowRecordSealer,
} from '@canopy/core-runtime/node/workflow/sealed-records';
import { daemonCredentialRoute } from '../canopy-runtime/daemon-credential-route';
import { writeFileAtomically } from '../lib/atomic-file';
import { getWorkflowVaultKeysFilePath } from '../lib/paths';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
  type SecretStoragePolicy,
} from '../lib/secure-storage-policy';
import { isErrnoException } from '../lib/type-guards';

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

type WorkflowVaultKeys = WorkflowRecordKeyBuffers;

function secureStorageError(error: unknown): WorkflowSealedStorageError {
  return new WorkflowSealedStorageError(
    'secure_storage_unavailable',
    getSecureStorageFailure(error),
  );
}

/** The shared decoder: the daemon's vault copy holds the same document. */
function parseKeyFile(text: string): WorkflowVaultKeys {
  return decodeWorkflowRecordKeyDocument(text);
}

function newKeyFileText(): string {
  return encodeWorkflowRecordKeyDocument({
    transcript: randomBytes(KEY_BYTES),
    attachment: randomBytes(KEY_BYTES),
    metadata: randomBytes(KEY_BYTES),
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
 * `onKeysInstalled` runs only after this call's own install commits.
 */
async function loadOrCreateKeys(
  keysFilePath: string,
  encryption: WorkflowVaultEncryptionPort,
  onKeysInstalled: (() => void) | undefined,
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
  const keys = parseKeyFile(text);
  try {
    onKeysInstalled?.();
  } catch {
    // Seeding the daemon copy never blocks main's own keys.
  }
  return keys;
}

export function createWorkflowSealedStorage(options: {
  keysFilePath: string;
  encryption: WorkflowVaultEncryptionPort;
  /** CAN-10549: called once after this storage installs a new key file. */
  onKeysInstalled?: () => void;
}): WorkflowSealedStorage {
  let sealer: Promise<WorkflowRecordSealer> | null = null;
  const getSealer = (): Promise<WorkflowRecordSealer> => {
    if (sealer) return sealer;
    const loading = loadOrCreateKeys(
      options.keysFilePath,
      options.encryption,
      options.onKeysInstalled,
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
      // CAN-10549: the daemon's vault copy; attach seeds an existing file.
      onKeysInstalled: () =>
        void daemonCredentialRoute.seedFamily('workflow-vault-keys'),
    });
    sealedStorageByKeysFile.set(keysFilePath, storage);
  }
  return storage;
}
