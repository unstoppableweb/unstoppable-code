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
      readonly generation: string;
      readonly key: Uint8Array;
    }
  | { readonly kind: 'none' };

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

export function readWorkflowVaultKeySeed(): Promise<WorkflowVaultKeySeedRead> {
  return createWorkflowVaultKeySeedSource({
    keysFilePath: getWorkflowVaultKeysFilePath(),
    encryption: getSecretStoragePolicy(),
  }).read();
}
