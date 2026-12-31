import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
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

/** The only purpose the `workflow-vault-keys` row resolves. */
export const WORKFLOW_VAULT_KEYS_PURPOSE = 'workflow-seal';

const denied: GitHubCredentialMutation = { kind: 'blocked', reason: 'denied' };

/** Under the secure data root; secret-free, so it holds only its version. */
export const WORKFLOW_VAULT_KEYS_CONFLICT_FILE = 'workflow-vault-keys.conflict';

/**
 * CAN-10549 (Val's condition 3): the daemon-only, persisted record that a
 * seed of the workflow data keys hit a conflict, so the vault copy may be
 * planted. Written once, never cleared in-band: removing it, with the vault
 * entry, then restarting the daemon (the latch is per process) is the
 * out-of-band recovery.
 */
export interface WorkflowVaultKeysConflictMarker {
  /** False only when it is certainly absent; any read failure fails closed. */
  present(): Promise<boolean>;
  /** Latches at once, then persists best effort; never throws. */
  record(): Promise<void>;
  /** Synchronous: a conflict this process recorded or read. */
  latched(): boolean;
}

/** The marker under `<secure>/`, written like the PAT's fence sidecar. */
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
  // The latch outlives a marker write that failed, for this process.
  let conflicted = false;
  return {
    latched: () => conflicted,
    async present() {
      if (conflicted) return true;
      try {
        await lstat(path);
      } catch (error) {
        // Any doubt refuses this call, but only a marker latches.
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
        // `wx`: the first conflict's marker stands; a repeat changes nothing.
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
      } catch {
        // A marker that couldn't be written leaves the seed's answer alone.
      }
    },
  };
}

function zeroKeys(keys: WorkflowRecordKeyBuffers): void {
  keys.transcript.fill(0);
  keys.attachment.fill(0);
  keys.metadata.fill(0);
}

/**
 * CAN-10549 (WF-1b): the `workflow-vault-keys` family's seed. The material is
 * a seal to the daemon's spawn secret, opened only inside the spawn owner
 * epoch (CAN-5865 L10); only the canonical key document reaches the
 * authority, whose install-once seed never replaces a held copy. There is no
 * plain save path, and no public-record check: the daemon can't decrypt
 * main's key file. The epoch is re-checked before the write, with the same
 * accepted window as the device key's mirror.
 */
export function createWorkflowVaultKeysFamily(options: {
  readonly authority: VaultFamilyAuthority;
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
  readonly epoch: RemoteControlDeviceKeyMirrorEpoch;
  /** Records a seed's `conflict`; the answer stays `conflict` either way. */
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

/** A record sealer over the daemon's vault copy of the workflow data keys. */
export type DaemonWorkflowRecordSealerFactory =
  () => Promise<WorkflowRecordSealer>;

/**
 * CAN-10549 (WF-1b): the daemon's workflow record sealer (WF-1a's envelope)
 * over the `workflow-vault-keys` vault copy, so it opens what main's sealer
 * sealed and the reverse. A missing or blocked copy is
 * `secure_storage_unavailable` and a bad document `key_file_invalid`; only a
 * sealer is cached, so a later seed is picked up. While the conflict marker
 * exists every call fails closed with `key_conflict`, and once this process
 * sees a conflict so does every seal and open of a sealer it already handed
 * out: a planted copy is never used. Trusted composition only: the first
 * daemon workflow writer installs it.
 */
export function createDaemonWorkflowRecordSealer(options: {
  readonly authority: Pick<VaultFamilyAuthority, 'resolve'>;
  readonly conflicts: Pick<
    WorkflowVaultKeysConflictMarker,
    'present' | 'latched'
  >;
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
      throw new WorkflowSealedStorageError('secure_storage_unavailable');
    try {
      const keys = decodeWorkflowRecordKeyDocument(resolved.material);
      try {
        // It copies the keys, so this copy is zero-filled here.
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
