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
  type WorkflowRecordAad,
} from '@canopy/core-runtime/node/workflow/sealed-records';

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
    if (isErrnoException(error) && error.code === 'EEXIST') {
      const installed = await readKeyFile(keysFilePath, encryption);
      if (installed) return installed;
    }
    throw error;
  }
  const keys = parseKeyFile(text);
  try {
    onKeysInstalled?.();
  } catch {}
  return keys;
}

export function createWorkflowSealedStorage(options: {
  keysFilePath: string;
  encryption: WorkflowVaultEncryptionPort;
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
      if (!isWorkflowSealedEnvelope(envelope)) {
        throw new WorkflowSealedStorageError('envelope_invalid');
      }
      return (await getSealer()).open(purpose, aad, envelope);
    },
  };
  return Object.freeze(storage);
}

const sealedStorageByKeysFile = new Map<string, WorkflowSealedStorage>();

export function getWorkflowSealedStorage(): WorkflowSealedStorage {
  const keysFilePath = getWorkflowVaultKeysFilePath();
  let storage = sealedStorageByKeysFile.get(keysFilePath);
  if (!storage) {
    storage = createWorkflowSealedStorage({
      keysFilePath,
      encryption: getSecretStoragePolicy(),
      onKeysInstalled: () =>
        void daemonCredentialRoute.seedFamily('workflow-vault-keys'),
    });
    sealedStorageByKeysFile.set(keysFilePath, storage);
  }
  return storage;
}
