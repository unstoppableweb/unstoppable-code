import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { legacySecretNeedsAppMessage } from '@canopy/protocol/canopy-core';
import type { PlatformSecureFileServices } from '../../platform/platform-services';
import {
  createWorkflowRecordSealer,
  decodeWorkflowRecordKeyDocument,
  encodeWorkflowRecordKeyDocument,
  WorkflowSealedStorageError,
  type WorkflowRecordKeyBuffers,
  type WorkflowRecordSealer,
} from '../workflow/sealed-records';
import type { IntegrationCredentialFamily } from './credential-module';
import { WORKFLOW_VAULT_KEYS_FAMILY_ROW } from './families';
import type {
  GitHubCredentialIdentity,
  GitHubCredentialMutation,
  VaultFamilyAuthority,
} from './github-credential-authority';
import type { RemoteControlDeviceKeyMirrorEpoch } from './remote-control-device-key-mirror';

export const WORKFLOW_VAULT_KEYS_PURPOSE = 'workflow-seal';

const denied: GitHubCredentialMutation = { kind: 'blocked', reason: 'denied' };

export const WORKFLOW_VAULT_KEYS_CONFLICT_FILE = 'workflow-vault-keys.conflict';

export interface WorkflowVaultKeysConflictMarker {
  present(): Promise<boolean>;
  record(): Promise<void>;
  latched(): boolean;
}

export function createWorkflowVaultKeysConflictMarker(options: {
  readonly secureDataRoot: string;
  readonly secureFiles: Pick<
    PlatformSecureFileServices,
    'permissions' | 'syncDirectory'
  >;
}): WorkflowVaultKeysConflictMarker {
  if (!isAbsolute(options.secureDataRoot))
    throw new TypeError('The conflict marker root must be absolute.');
  const folder = options.secureDataRoot;
  const path = join(folder, WORKFLOW_VAULT_KEYS_CONFLICT_FILE);
  let conflicted = false;
  return {
    latched: () => conflicted,
    async present() {
      if (conflicted) return true;
      try {
        await lstat(path);
      } catch (error) {
        return !(
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
        );
      }
      conflicted = true;
      return true;
    },
    async record() {
      conflicted = true;
      try {
        const file = await open(path, 'wx', 0o600);
        try {
          await file.writeFile(JSON.stringify({ version: 1 }));
          await file.sync();
        } finally {
          await file.close();
        }
        await options.secureFiles
          .permissions({
            path,
            kind: 'file',
            mode: 'owner-only',
            action: 'restrict',
            foreignTrustees: 'refuse',
          })
          .catch(() => undefined);
        await options.secureFiles.syncDirectory(folder);
      } catch {}
    },
  };
}

function zeroKeys(keys: WorkflowRecordKeyBuffers): void {
  keys.transcript.fill(0);
  keys.attachment.fill(0);
  keys.metadata.fill(0);
}

export function createWorkflowVaultKeysFamily(options: {
  readonly authority: VaultFamilyAuthority;
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
  readonly epoch: RemoteControlDeviceKeyMirrorEpoch;
  readonly conflicts: Pick<WorkflowVaultKeysConflictMarker, 'record'>;
}): IntegrationCredentialFamily {
  const { authority, epoch, conflicts } = options;
  const row = WORKFLOW_VAULT_KEYS_FAMILY_ROW;
  const open = (): boolean => {
    try {
      return epoch.state() === 'open';
    } catch {
      return false;
    }
  };
  const familyAuthority: VaultFamilyAuthority = {
    resolve: (purpose) => authority.resolve(purpose),
    clear: () => authority.clear(),
    set: () => Promise.resolve(denied),
    importIfAbsent: async (input) => {
      if (!open()) return denied;
      let plain: Uint8Array;
      try {
        plain = epoch.unseal(
          row.family,
          input.legacyGeneration,
          input.material,
        );
      } catch {
        return denied;
      }
      let canonical: Buffer | null = null;
      try {
        let keys: WorkflowRecordKeyBuffers;
        try {
          keys = decodeWorkflowRecordKeyDocument(plain);
        } catch {
          return denied;
        }
        try {
          canonical = Buffer.from(encodeWorkflowRecordKeyDocument(keys));
        } finally {
          zeroKeys(keys);
        }
        if (!open()) return denied;
        const outcome = await authority.importIfAbsent({
          ...input,
          material: canonical,
        });
        if (outcome.kind === 'conflict')
          await conflicts.record().catch(() => undefined);
        return outcome;
      } finally {
        plain.fill(0);
        canonical?.fill(0);
      }
    },
  };
  return {
    row,
    authority: familyAuthority,
    legacyGeneration: options.legacyGeneration,
  };
}

export type DaemonWorkflowRecordSealerFactory =
  () => Promise<WorkflowRecordSealer>;

export function createDaemonWorkflowRecordSealer(options: {
  readonly authority: Pick<VaultFamilyAuthority, 'resolve'>;
  readonly conflicts: Pick<
    WorkflowVaultKeysConflictMarker,
    'present' | 'latched'
  >;
  readonly needsApp?: () => Promise<boolean>;
}): DaemonWorkflowRecordSealerFactory {
  const { conflicts } = options;
  const refuseConflicted = (): void => {
    if (conflicts.latched())
      throw new WorkflowSealedStorageError('key_conflict');
  };
  let sealer: Promise<WorkflowRecordSealer> | null = null;
  const load = async (): Promise<WorkflowRecordSealer> => {
    const resolved = await options.authority.resolve(
      WORKFLOW_VAULT_KEYS_PURPOSE,
    );
    if (resolved.kind !== 'available')
      throw new WorkflowSealedStorageError(
        'secure_storage_unavailable',
        null,
        resolved.kind === 'absent' && (await options.needsApp?.()) === true
          ? legacySecretNeedsAppMessage('workflow-vault-keys')
          : undefined,
      );
    try {
      const keys = decodeWorkflowRecordKeyDocument(resolved.material);
      try {
        const inner = createWorkflowRecordSealer(keys);
        return Object.freeze({
          seal: (purpose, aad, plaintext) => {
            refuseConflicted();
            return inner.seal(purpose, aad, plaintext);
          },
          open: (purpose, aad, envelope) => {
            refuseConflicted();
            return inner.open(purpose, aad, envelope);
          },
        } satisfies WorkflowRecordSealer);
      } finally {
        zeroKeys(keys);
      }
    } finally {
      resolved.material.fill(0);
    }
  };
  const cached = (): Promise<WorkflowRecordSealer> => {
    if (sealer) return sealer;
    const loading = load();
    sealer = loading;
    loading.catch(() => {
      if (sealer === loading) sealer = null;
    });
    return loading;
  };
  return async () => {
    if (await conflicts.present())
      throw new WorkflowSealedStorageError('key_conflict');
    return cached();
  };
}
