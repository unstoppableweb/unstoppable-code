export const VAULT_RECORD_FORMAT = Object.freeze({
  version: 1,
  cipher: 'aes-256-gcm',
  keyBytes: 32,
  nonceBytes: 12,
  tagBytes: 16,
  kdfHash: 'sha256',
  macHash: 'sha256',
  deleteReceiptHash: 'sha256',
  domains: Object.freeze({
    dataKeyWrap: 'canopy.vault.data-key-wrap',
    sealSubkey: 'canopy.vault.subkey.seal',
    receiptSubkey: 'canopy.vault.subkey.receipt',
    sealedSecret: 'canopy.vault.sealed-secret',
    putReceipt: 'canopy.vault.put-receipt',
    deleteReceipt: 'canopy.vault.delete-receipt',
  }),
} as const);

export const VAULT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,57}$/;
export const VAULT_KEY_SLOT_PREFIX = 'vault-';

export const VAULT_SECRET_MAX_BYTES = 1_000_000;

export interface VaultSealedBox {
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly tag: Uint8Array;
}
