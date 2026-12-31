import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';

import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ACCOUNT_PROXY_KEYS_FAMILY_ROW } from '@canopy/core-runtime/node/vault';
import { daemonCredentialRoute } from '../canopy-runtime/daemon-credential-route';
import {
  parseStoredAccountProxyFile,
  readStoredAccountProxyFile,
  type AccountProxyKeyRejection,
  type StoredFile,
  type StoredRecord,
} from './account-proxy-credentials-persisted';
import { writeFileAtomically } from './atomic-file';
import { getAccountProxyCredentialStorePath } from './paths';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
  type SecretStoragePolicy,
} from './secure-storage-policy';

export interface AccountProxyCredentials {
  readonly managementKey: string;
  readonly clientKey: string | null;
  readonly keyRejection?: AccountProxyKeyRejection | null;
}

export class AccountProxyStorageUnavailableError extends Error {
  constructor(readonly secureStorageFailure?: SecureStorageFailure) {
    super('Secure storage unavailable');
    this.name = 'AccountProxyStorageUnavailableError';
  }
}

function availableStorage(): SecretStoragePolicy {
  const policy = getSecretStoragePolicy();
  const run = <T>(operation: () => T): T => {
    try {
      return operation();
    } catch (error) {
      const failure = getSecureStorageFailure(error);
      if (failure) throw new AccountProxyStorageUnavailableError(failure);
      throw error;
    }
  };
  return {
    ...policy,
    assertCanWrite: () => run(() => policy.assertCanWrite()),
    encrypt: (text) => run(() => policy.encrypt(text)),
    decrypt: (ciphertext) => run(() => policy.decrypt(ciphertext)),
  };
}

async function readStore(): Promise<StoredFile> {
  const bytes = await readStoredAccountProxyFile();
  return bytes
    ? parseStoredAccountProxyFile(bytes)
    : { version: 1, records: {} };
}

async function writeStore(
  file: StoredFile,
  requiresWrite = false,
): Promise<void> {
  const path = getAccountProxyCredentialStorePath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (requiresWrite) availableStorage().assertCanWrite();
  await writeFileAtomically(path, JSON.stringify(file, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
}

let mutationQueue: Promise<void> = Promise.resolve();

function queueMutation(
  mutation: (records: Record<string, StoredRecord>) => void,
  requiresWrite = false,
): Promise<void> {
  const next = mutationQueue.then(async () => {
    const file = await readStore();
    const records = { ...file.records };
    mutation(records);
    try {
      await writeStore({ version: 1, records }, requiresWrite);
    } finally {
      void daemonCredentialRoute.seedFamily(
        ACCOUNT_PROXY_KEYS_FAMILY_ROW.family,
      );
    }
  });
  mutationQueue = next.catch(() => undefined);
  return next;
}

export async function loadAccountProxyCredentials(
  connectionId: string,
): Promise<AccountProxyCredentials | null> {
  const storage = availableStorage();
  await mutationQueue;
  const record = (await readStore()).records[connectionId];
  if (!record) return null;
  return {
    managementKey: storage.decrypt(
      Buffer.from(record.encryptedManagementKeyBase64, 'base64'),
    ),
    clientKey: record.encryptedClientKeyBase64
      ? storage.decrypt(Buffer.from(record.encryptedClientKeyBase64, 'base64'))
      : null,
    keyRejection: record.keyRejection ?? null,
  };
}

export async function saveAccountProxyCredentials(
  connectionId: string,
  credentials: AccountProxyCredentials,
): Promise<void> {
  const storage = availableStorage();
  storage.assertCanWrite();
  const encrypt = (value: string): string =>
    storage.encrypt(value).toString('base64');
  await queueMutation((records) => {
    records[connectionId] = {
      encryptedManagementKeyBase64: encrypt(credentials.managementKey),
      ...(credentials.clientKey
        ? { encryptedClientKeyBase64: encrypt(credentials.clientKey) }
        : {}),
      updatedAt: new Date().toISOString(),
    };
  }, true);
}

export async function restoreAccountProxyCredentials(
  connectionId: string,
  credentials: AccountProxyCredentials,
): Promise<void> {
  const storage = availableStorage();
  storage.assertCanWrite();
  const encrypt = (value: string): string =>
    storage.encrypt(value).toString('base64');
  await queueMutation((records) => {
    records[connectionId] = {
      encryptedManagementKeyBase64: encrypt(credentials.managementKey),
      ...(credentials.clientKey
        ? { encryptedClientKeyBase64: encrypt(credentials.clientKey) }
        : {}),
      ...(credentials.keyRejection
        ? { keyRejection: credentials.keyRejection }
        : {}),
      updatedAt: new Date().toISOString(),
    };
  }, true);
}

export async function markAccountProxyKeyRejected(
  connectionId: string,
  keyRejection: AccountProxyKeyRejection,
  rejectedKey: string,
): Promise<void> {
  const storage = availableStorage();
  await queueMutation((records) => {
    const current = records[connectionId];
    if (!current) return;
    const storedKey = storage.decrypt(
      Buffer.from(current.encryptedManagementKeyBase64, 'base64'),
    );
    if (storedKey !== rejectedKey) return;
    records[connectionId] = {
      ...current,
      keyRejection,
      updatedAt: new Date().toISOString(),
    };
  });
}

export async function deleteAccountProxyCredentials(
  connectionId: string,
): Promise<void> {
  await queueMutation((records) => {
    delete records[connectionId];
  });
}
