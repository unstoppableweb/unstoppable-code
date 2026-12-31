import { hkdfSync, randomFillSync } from 'node:crypto';

import { isAesKey, openBox, sealBox } from './aes-gcm';
import { encodeCanonical } from './canonical-encoding';
import {
  vaultIntegrityFailure,
  type VaultIntegrityFailure,
} from './integrity-failure';
import {
  VAULT_ID_PATTERN,
  VAULT_RECORD_FORMAT,
  type VaultSealedBox,
} from './record-format';
import { zeroBytes } from './zero-bytes';

const { keyBytes, kdfHash, version, domains } = VAULT_RECORD_FORMAT;

export type VaultSubkeyPurpose = 'seal' | 'receipt';

export interface VaultSubkeys {
  readonly vaultId: string;
}

export type VaultDataKeyUnwrap =
  | { readonly kind: 'unwrapped'; readonly dataKey: Uint8Array }
  | VaultIntegrityFailure;

const heldSubkeys = new WeakMap<
  VaultSubkeys,
  Record<VaultSubkeyPurpose, Uint8Array>
>();

export function isVaultId(value: unknown): value is string {
  return typeof value === 'string' && VAULT_ID_PATTERN.test(value);
}

function checkVaultId(vaultId: string): void {
  if (!isVaultId(vaultId)) throw new TypeError('Invalid vault ID.');
}

function wrapAad(vaultId: string): Uint8Array {
  return encodeCanonical(domains.dataKeyWrap, [
    ['uint', version],
    ['text', vaultId],
  ]);
}

export function generateVaultKey(): Uint8Array {
  return randomFillSync(new Uint8Array(keyBytes));
}

export function wrapDataKey(
  kek: Uint8Array,
  dataKey: Uint8Array,
  vaultId: string,
): VaultSealedBox {
  if (!isAesKey(kek) || !isAesKey(dataKey))
    throw new TypeError(`Vault keys must be ${keyBytes} bytes.`);
  checkVaultId(vaultId);
  return sealBox(kek, dataKey, wrapAad(vaultId));
}

export function unwrapDataKey(
  kek: Uint8Array,
  wrapped: VaultSealedBox,
  vaultId: string,
): VaultDataKeyUnwrap {
  if (!isVaultId(vaultId)) return vaultIntegrityFailure('vault_id');
  const opened = openBox(kek, wrapped, wrapAad(vaultId));
  if (opened.kind !== 'opened') return opened;
  if (opened.plaintext.byteLength !== keyBytes) {
    zeroBytes(opened.plaintext);
    return vaultIntegrityFailure('length');
  }
  return { kind: 'unwrapped', dataKey: opened.plaintext };
}

function deriveSubkey(
  dataKey: Uint8Array,
  vaultId: string,
  domain: string,
): Uint8Array {
  const info = encodeCanonical(domain, [
    ['uint', version],
    ['text', vaultId],
  ]);
  return new Uint8Array(
    hkdfSync(kdfHash, dataKey, new Uint8Array(0), info, keyBytes),
  );
}

export function deriveVaultSubkeys(
  dataKey: Uint8Array,
  vaultId: string,
): VaultSubkeys {
  if (!isAesKey(dataKey))
    throw new TypeError(`Vault keys must be ${keyBytes} bytes.`);
  checkVaultId(vaultId);
  const handle: VaultSubkeys = Object.freeze({ vaultId });
  heldSubkeys.set(handle, {
    seal: deriveSubkey(dataKey, vaultId, domains.sealSubkey),
    receipt: deriveSubkey(dataKey, vaultId, domains.receiptSubkey),
  });
  return handle;
}

export function withVaultSubkey<T>(
  keys: VaultSubkeys,
  purpose: VaultSubkeyPurpose,
  use: (key: Uint8Array) => T,
): T {
  const held = heldSubkeys.get(keys);
  if (!held) throw disposedError();
  return use(held[purpose]);
}

export function isVaultSubkeysHeld(keys: VaultSubkeys): boolean {
  return heldSubkeys.has(keys);
}

function disposedError(): Error {
  return new Error('Vault keys are disposed or unknown.');
}

export function assertVaultSubkeysHeld(keys: VaultSubkeys): void {
  if (!heldSubkeys.has(keys)) throw disposedError();
}

export function disposeVaultSubkeys(keys: VaultSubkeys): void {
  const held = heldSubkeys.get(keys);
  if (!held) return;
  heldSubkeys.delete(keys);
  zeroBytes(held.seal, held.receipt);
}
