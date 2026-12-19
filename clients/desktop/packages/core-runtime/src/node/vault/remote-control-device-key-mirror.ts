import type { IntegrationCredentialFamily } from './credential-module';
import type { DaemonVaultFamilyRow } from './families';
import type {
  GitHubCredentialIdentity,
  GitHubCredentialMutation,
  VaultFamilyAuthority,
} from './github-credential-authority';
import type { MigrationObservation } from './migration-ports';
import { deriveRemoteControlDeviceId } from './remote-control-device-key';

/**
 * The daemon's spawn owner epoch as the mirror family uses it (CAN-5865 L10,
 * F-A). `unseal` throws on any failure; the caller zero-fills its result.
 */
export interface RemoteControlDeviceKeyMirrorEpoch {
  state(): 'open' | 'closed';
  unseal(family: string, generation: string, envelope: Uint8Array): Uint8Array;
}

const denied: GitHubCredentialMutation = { kind: 'blocked', reason: 'denied' };

/**
 * CAN-5865 q-11 route B (Windows only): the `remote-control-device-key.mirror`
 * family's seed. The material is a seal to the daemon's spawn secret; only
 * the opened key reaches the authority, and only inside the spawn owner
 * epoch. There is no plain save path.
 *
 * The `.pub` record check catches corruption only: the same user can rewrite
 * both files. The refusal isn't atomic with the commit: the epoch is
 * re-checked after the record read, but `importIfAbsent` can wait before it
 * commits and takes no epoch guard, so a swap in that window doesn't stop the
 * write. That window is accepted: the material already authenticated under
 * the spawn key, so it came from the spawn-secret holder, and a swap needs
 * the spawning desktop dead first.
 */
export function createRemoteControlDeviceKeyMirrorFamily(options: {
  readonly row: DaemonVaultFamilyRow;
  readonly authority: VaultFamilyAuthority;
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
  readonly epoch: RemoteControlDeviceKeyMirrorEpoch;
  /** `observeRemoteControlDeviceKeySource` over the daemon's data root. */
  readonly observe: () => Promise<MigrationObservation>;
}): IntegrationCredentialFamily {
  const { row, authority, epoch, observe } = options;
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
      try {
        let observed: MigrationObservation;
        try {
          observed = await observe();
        } catch {
          return denied;
        }
        if (
          observed.kind !== 'present' ||
          deriveRemoteControlDeviceId(plain) !== observed.generation
        )
          return denied;
        // Re-checked after the asynchronous record read: a swap meanwhile refuses.
        if (!open()) return denied;
        return await authority.importIfAbsent({ ...input, material: plain });
      } finally {
        plain.fill(0);
      }
    },
  };
  return {
    row,
    authority: familyAuthority,
    legacyGeneration: options.legacyGeneration,
  };
}
