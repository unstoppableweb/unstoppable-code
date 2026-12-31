import type {
  VaultEntryMetadata,
  VaultRevision,
  VaultSecretPin,
  VaultSecretRef,
  VaultStatusGetResult,
} from '@canopy/protocol/canopy-core';

export type {
  VaultEntryMetadata,
  VaultRevision,
  VaultSecretPin,
  VaultSecretRef,
} from '@canopy/protocol/canopy-core';

export type VaultBlockReason =
  | 'locked'
  | 'denied'
  | 'unavailable'
  | 'corrupt'
  | 'key_missing'
  | 'expired';

export type VaultAdmission =
  | { readonly kind: 'admitted' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'revoked' }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'blocked'; readonly reason: VaultBlockReason };

export type VaultNotFound = {
  readonly kind: 'not_found';
  readonly reason: 'absent' | 'deleted' | 'foreign_vault';
};

export type VaultReadOutcome =
  | {
      readonly kind: 'available';
      readonly pin: VaultSecretPin;
      readonly material: Uint8Array;
    }
  | VaultNotFound
  | {
      readonly kind: 'unconfirmed';
      readonly state: 'unconfirmed' | 'delete_unconfirmed';
    }
  | { readonly kind: 'blocked'; readonly reason: VaultBlockReason };

export type VaultIoClass =
  | 'no_space'
  | 'access_denied'
  | 'not_permitted'
  | 'read_only'
  | 'io'
  | 'busy'
  | 'other';

export type VaultMutationStep = 'hold' | 'apply' | 'write';

export type VaultMutationFailure =
  | VaultNotFound
  | {
      readonly kind: 'revision_conflict';
      readonly currentRevision: VaultRevision;
    }
  | { readonly kind: 'refused'; readonly reason: 'managed_family' }
  | { readonly kind: 'refused'; readonly reason: 'entry_closed' }
  | { readonly kind: 'refused'; readonly reason: 'closure_unrecorded' }
  | { readonly kind: 'idempotency_conflict' }
  | { readonly kind: 'superseded'; readonly ref: VaultSecretRef }
  | { readonly kind: 'outcome_unknown'; readonly ref: VaultSecretRef }
  | {
      readonly kind: 'unavailable';
      readonly ref: VaultSecretRef;
      readonly step?: VaultMutationStep;
      readonly io?: VaultIoClass;
    };

export type VaultPutOutcome =
  | { readonly kind: 'committed'; readonly pin: VaultSecretPin }
  | {
      readonly kind: 'blocked';
      readonly reason: Exclude<VaultBlockReason, 'expired'>;
    }
  | VaultMutationFailure;

export type VaultDeleteOutcome =
  | {
      readonly kind: 'committed';
      readonly ref: VaultSecretRef;
      readonly tombstoneRevision: VaultRevision;
    }
  | VaultMutationFailure;

interface VaultPutMaterial {
  readonly label: string;
  readonly material: Uint8Array;
  readonly expiresAt: string | null;
  readonly idempotencyKey: string;
}

export type VaultPutRequest = VaultPutMaterial &
  (
    | {
        readonly entryId: null;
        readonly expectedRevision: null;
        readonly family: string;
      }
    | { readonly ref: VaultSecretRef; readonly expectedRevision: VaultRevision }
  );

export interface VaultDeleteRequest {
  readonly ref: VaultSecretRef;
  readonly expectedRevision: VaultRevision;
  readonly idempotencyKey: string;
}

export interface VaultRepository {
  get(ref: VaultSecretRef): Promise<VaultReadOutcome>;
  list(): Promise<readonly VaultEntryMetadata[]>;
  admit(pin: VaultSecretPin): VaultAdmission;
  status(): VaultStatusGetResult;
}

export interface VaultFamilyWriter {
  readonly family: string;
  put(request: VaultPutRequest): Promise<VaultPutOutcome>;
  delete(request: VaultDeleteRequest): Promise<VaultDeleteOutcome>;
}

export type VaultLastCommittedRead =
  | {
      readonly kind: 'available';
      readonly pin: VaultSecretPin;
      readonly material: Uint8Array;
      readonly pendingIntent: string;
    }
  | {
      readonly kind: 'empty';
      readonly ref: VaultSecretRef;
      readonly pendingIntent: string;
    }
  | { readonly kind: 'open' }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'blocked'; readonly reason: VaultBlockReason }
  | VaultNotFound
  | { readonly kind: 'refused'; readonly reason: 'managed_family' };

export interface VaultFamilyRecoveryWriter extends VaultFamilyWriter {
  readLastCommitted(ref: VaultSecretRef): Promise<VaultLastCommittedRead>;
}
