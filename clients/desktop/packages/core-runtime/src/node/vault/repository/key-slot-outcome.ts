import type {
  PlatformKeySlot,
  PlatformKeySlotBlocked,
  PlatformKeySlotReadResult,
  PlatformSecretProtectionBackend,
  PlatformSecretProtectionState,
  PlatformSecretProtectionUnavailableReason,
} from '../../../platform/secret-protection';
import {
  vaultIntegrityFailure,
  type VaultIntegrityFailure,
} from './integrity-failure';
import {
  VAULT_ID_PATTERN,
  VAULT_KEY_SLOT_PREFIX,
  type VaultSealedBox,
} from './record-format';
import { unwrapDataKey } from './vault-keys';
import { zeroBytes } from './zero-bytes';

export function vaultKeySlot(vaultId: string): PlatformKeySlot {
  if (typeof vaultId !== 'string' || !VAULT_ID_PATTERN.test(vaultId))
    throw new TypeError('Invalid vault ID.');
  return { name: `${VAULT_KEY_SLOT_PREFIX}${vaultId}` };
}

export type VaultKeySlotObservation =
  | { readonly kind: 'not_probed' }
  | { readonly kind: 'unwrapped' }
  | { readonly kind: 'absent' }
  | VaultIntegrityFailure
  | PlatformKeySlotBlocked
  | { readonly kind: 'rejected' };

export type VaultKeySlotRead =
  | {
      readonly observation: { readonly kind: 'unwrapped' };
      readonly dataKey: Uint8Array;
    }
  | {
      readonly observation: Exclude<
        VaultKeySlotObservation,
        { readonly kind: 'unwrapped' }
      >;
      readonly dataKey: null;
    };

export function observeVaultKeySlotRead(
  read: PlatformKeySlotReadResult,
  wrapped: VaultSealedBox,
  vaultId: string,
): VaultKeySlotRead {
  switch (read.kind) {
    case 'present': {
      try {
        const unwrap = unwrapDataKey(read.material, wrapped, vaultId);
        return unwrap.kind === 'unwrapped'
          ? { observation: { kind: 'unwrapped' }, dataKey: unwrap.dataKey }
          : { observation: unwrap, dataKey: null };
      } finally {
        zeroBytes(read.material);
      }
    }
    case 'corrupt':
      return { observation: vaultIntegrityFailure('slot'), dataKey: null };
    default:
      return { observation: read, dataKey: null };
  }
}

export type VaultKeySlotProtection =
  | {
      readonly state: 'unknown' | 'available' | 'denied' | 'key_missing';
      readonly backend: PlatformSecretProtectionBackend;
    }
  | {
      readonly state: 'locked';
      readonly backend: PlatformSecretProtectionBackend;
      readonly evidence: 'reported' | 'inferred';
    }
  | {
      readonly state: 'unavailable';
      readonly backend: PlatformSecretProtectionBackend;
      readonly reason: PlatformSecretProtectionUnavailableReason;
    };

export type VaultKeySlotEntryBlock =
  | 'locked'
  | 'denied'
  | 'unavailable'
  | 'key_missing';

export interface VaultKeySlotOutcome {
  readonly protection: VaultKeySlotProtection;
  readonly entryBlock: VaultKeySlotEntryBlock | null;
}

export interface VaultKeySlotOutcomeInput {
  readonly backend: PlatformSecretProtectionBackend;
  readonly observation: VaultKeySlotObservation;
  readonly status: PlatformSecretProtectionState | null;
}

export function mapVaultKeySlotOutcome(
  input: VaultKeySlotOutcomeInput,
): VaultKeySlotOutcome {
  const { backend, observation, status } = input;
  const unavailable = (
    reason: PlatformSecretProtectionUnavailableReason,
  ): VaultKeySlotOutcome => ({
    protection: { state: 'unavailable', backend, reason },
    entryBlock: 'unavailable',
  });
  const locked = (evidence: 'reported' | 'inferred'): VaultKeySlotOutcome => ({
    protection: { state: 'locked', backend, evidence },
    entryBlock: 'locked',
  });
  const keyMissing: VaultKeySlotOutcome = {
    protection: { state: 'key_missing', backend },
    entryBlock: 'key_missing',
  };

  switch (observation.kind) {
    case 'not_probed':
      return {
        protection: { state: 'unknown', backend },
        entryBlock: 'unavailable',
      };
    case 'unwrapped':
      return { protection: { state: 'available', backend }, entryBlock: null };
    case 'absent':
    case 'corrupt':
      return keyMissing;
    case 'rejected':
      return unavailable('backend_failed');
    case 'blocked':
      switch (observation.reason) {
        case 'locked':
          return locked(
            status?.state === 'locked' ? status.evidence : 'inferred',
          );
        case 'interaction_required':
          return locked('inferred');
        case 'denied':
          return {
            protection: { state: 'denied', backend },
            entryBlock: 'denied',
          };
        case 'unavailable':
          return unavailable(
            status?.state === 'unavailable' ? status.reason : 'backend_failed',
          );
        default: {
          const unreachable: never = observation.reason;
          void unreachable;
          return unavailable('backend_failed');
        }
      }
    default: {
      const unreachable: never = observation;
      void unreachable;
      return unavailable('backend_failed');
    }
  }
}
