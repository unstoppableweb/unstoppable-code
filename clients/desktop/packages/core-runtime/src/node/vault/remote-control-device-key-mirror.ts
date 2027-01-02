import type { IntegrationCredentialFamily } from './credential-module';
import type { DaemonVaultFamilyRow } from './families';
import type {
  GitHubCredentialIdentity,
  GitHubCredentialMutation,
  VaultFamilyAuthority,
} from './github-credential-authority';
import type { MigrationObservation } from './migration-ports';
import { deriveRemoteControlDeviceId } from './remote-control-device-key';

export interface RemoteControlDeviceKeyMirrorEpoch {
  state(): 'open' | 'closed';
  unseal(family: string, generation: string, envelope: Uint8Array): Uint8Array;
}

const denied: GitHubCredentialMutation = { kind: 'blocked', reason: 'denied' };

export function createRemoteControlDeviceKeyMirrorFamily(options: {
  readonly row: DaemonVaultFamilyRow;
  readonly authority: VaultFamilyAuthority;
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
  readonly epoch: RemoteControlDeviceKeyMirrorEpoch;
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
