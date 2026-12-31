export type PlatformSecretProtectionBackend =
  | 'macos_keychain'
  | 'windows_credential_manager'
  | 'windows_dpapi'
  | 'linux_secret_service'
  | 'server_file';

export type PlatformSecretProtectionUnavailableReason =
  | 'no_backend'
  | 'unsupported_session'
  | 'backend_failed'
  | 'authority_unavailable';

export type PlatformSecretProtectionState =
  | { readonly state: 'available' }
  | { readonly state: 'unknown' }
  | {
      readonly state: 'locked';
      readonly evidence: 'reported' | 'inferred';
    }
  | { readonly state: 'denied' }
  | {
      readonly state: 'unavailable';
      readonly reason: PlatformSecretProtectionUnavailableReason;
    };

export interface PlatformKeySlot {
  readonly name: string;
}

export interface PlatformSecretProtectionCallOptions {
  readonly signal: AbortSignal;
}

export interface PlatformKeySlotCallOptions extends PlatformSecretProtectionCallOptions {
  readonly interaction: 'never' | 'allowed';
}

export interface PlatformKeySlotWriteOptions extends PlatformKeySlotCallOptions {
  readonly mode: 'create' | 'replace';
}

export type PlatformKeySlotBlockReason =
  | 'locked'
  | 'interaction_required'
  | 'denied'
  | 'unavailable';

export interface PlatformKeySlotBlocked {
  readonly kind: 'blocked';
  readonly reason: PlatformKeySlotBlockReason;
}

export type PlatformKeySlotReadResult =
  | { readonly kind: 'present'; readonly material: Uint8Array }
  | { readonly kind: 'absent' }
  | { readonly kind: 'corrupt' }
  | PlatformKeySlotBlocked;

export type PlatformKeySlotWriteResult =
  | { readonly kind: 'written' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'uncertain' }
  | { readonly kind: 'failed' }
  | PlatformKeySlotBlocked;

export type PlatformKeySlotDeleteResult =
  | { readonly kind: 'deleted' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'uncertain' }
  | PlatformKeySlotBlocked;

export interface PlatformSecretProtectionServices {
  readonly backend: PlatformSecretProtectionBackend;
  status(
    options: PlatformSecretProtectionCallOptions,
  ): Promise<PlatformSecretProtectionState>;
  readKeySlot(
    slot: PlatformKeySlot,
    options: PlatformKeySlotCallOptions,
  ): Promise<PlatformKeySlotReadResult>;
  writeKeySlot(
    slot: PlatformKeySlot,
    material: Uint8Array,
    options: PlatformKeySlotWriteOptions,
  ): Promise<PlatformKeySlotWriteResult>;
  deleteKeySlot(
    slot: PlatformKeySlot,
    options: PlatformKeySlotCallOptions,
  ): Promise<PlatformKeySlotDeleteResult>;
}
