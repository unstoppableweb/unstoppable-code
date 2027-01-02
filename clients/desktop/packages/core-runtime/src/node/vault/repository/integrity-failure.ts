export type VaultIntegrityStep =
  | 'slot'
  | 'key'
  | 'vault_id'
  | 'fields'
  | 'box'
  | 'length'
  | 'tag';

export interface VaultIntegrityFailure {
  readonly kind: 'corrupt';
  readonly step: VaultIntegrityStep;
}

export function vaultIntegrityFailure(
  step: VaultIntegrityStep,
): VaultIntegrityFailure {
  return Object.freeze({ kind: 'corrupt', step });
}
