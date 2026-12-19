import { readFile } from 'node:fs/promises';
import { legacyPatCiphertextGeneration } from '@canopy/core-runtime/node/vault';
import {
  decodeWorkflowRecordKeyDocument,
  encodeWorkflowRecordKeyDocument,
  type WorkflowRecordKeyBuffers,
} from '@canopy/core-runtime/node/workflow/sealed-records';
import { getWorkflowVaultKeysFilePath } from './paths';
import {
  getSecretStoragePolicy,
  type SecretStoragePolicy,
} from './secure-storage-policy';

export type WorkflowVaultKeySeedRead =
  | {
      readonly kind: 'seed';
      /** SHA-256 hex of the exact key-file bytes, as the daemon hashes them. */
      readonly generation: string;
      /** The canonical key document's UTF-8; the caller zeroes it. */
      readonly key: Uint8Array;
    }
  | { readonly kind: 'none' };

/**
 * CAN-10549: the workflow data keys' seed source. Reads the key file once as
 * raw bytes, so the generation hashes exactly the bytes the keys came from.
 * Read-only: it never creates keys, so with no file there is no seed.
 */
export function createWorkflowVaultKeySeedSource(options: {
  readonly keysFilePath: string;
  readonly encryption: Pick<SecretStoragePolicy, 'assertCanRead' | 'decrypt'>;
}): { read(): Promise<WorkflowVaultKeySeedRead> } {
  return {
    read: async () => {
      let wrapped: Buffer;
      try {
        wrapped = await readFile(options.keysFilePath);
      } catch {
        return { kind: 'none' };
      }
      let keys: WorkflowRecordKeyBuffers;
      try {
        options.encryption.assertCanRead();
        keys = decodeWorkflowRecordKeyDocument(
          options.encryption.decrypt(wrapped),
        );
      } catch {
        return { kind: 'none' };
      }
      try {
        // Re-encoded canonically, so the vault compares one form only.
        return {
          kind: 'seed',
          generation: legacyPatCiphertextGeneration(wrapped),
          key: Buffer.from(encodeWorkflowRecordKeyDocument(keys), 'utf8'),
        };
      } finally {
        keys.transcript.fill(0);
        keys.attachment.fill(0);
        keys.metadata.fill(0);
      }
    },
  };
}

/** Main's own key file; see {@link createWorkflowVaultKeySeedSource}. */
export function readWorkflowVaultKeySeed(): Promise<WorkflowVaultKeySeedRead> {
  return createWorkflowVaultKeySeedSource({
    keysFilePath: getWorkflowVaultKeysFilePath(),
    encryption: getSecretStoragePolicy(),
  }).read();
}
