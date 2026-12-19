import { Buffer } from 'node:buffer';
import {
  createCipheriv,
  createDecipheriv,
  hkdf,
  randomBytes,
} from 'node:crypto';
import { promisify } from 'node:util';
import {
  VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH,
  VaultFamilyNameSchema,
} from '@canopy/protocol/canopy-core';

/**
 * CAN-5865 L10: the HKDF info label for a vault family seed sealed to a
 * daemon's spawn owner secret. D3's HMACs key on the secret itself
 * (connection.ts), so no proof can stand in for this key or the reverse.
 */
export const VAULT_SEED_SEAL_LABEL = 'canopy-vault-seed-v1';

const ENVELOPE_PREFIX = 'cvs1.';
const SECRET_BYTES = 32;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const GENERATION = /^[a-f0-9]{64}$/;
const DATA_ROOT_HASH = /^[0-9a-f]{64}$/;
const ENVELOPE = /^cvs1\.[A-Za-z0-9_-]+$/;
/** The largest sealed body whose envelope still fits the seed's material field. */
const MAX_BODY_BYTES = Math.floor(
  ((VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH - ENVELOPE_PREFIX.length) * 3) / 4,
);

function refused(): Error {
  return new Error('Vault family seed seal refused.');
}

function usableFamily(family: string): boolean {
  return VaultFamilyNameSchema.safeParse(family).success;
}

function additionalData(family: string, generation: string): Buffer {
  return Buffer.from(
    `${VAULT_SEED_SEAL_LABEL}\n${family}\n${generation}`,
    'utf8',
  );
}

function usableKey(key: Uint8Array): boolean {
  return key.length === KEY_BYTES;
}

const hkdfKey = promisify(hkdf);

/**
 * The AES-256-GCM key for one family's seeds under one spawn secret: HKDF-SHA256
 * salted with the data root hash. Refuses a secret that is not 32 bytes or is
 * all zero (a zero-filled handoff buffer), and a malformed hash or family.
 * Asynchronous so Electron main never derives on its thread; the secret is
 * copied first, so the caller may zero-fill its own at once.
 */
export async function deriveVaultSeedKey(
  secret: Uint8Array,
  dataRootHash: string,
  family: string,
): Promise<Buffer> {
  if (
    secret.length !== SECRET_BYTES ||
    secret.every((byte) => byte === 0) ||
    !DATA_ROOT_HASH.test(dataRootHash) ||
    !usableFamily(family)
  )
    throw refused();
  const copy = Buffer.from(secret);
  try {
    return Buffer.from(
      await hkdfKey(
        'sha256',
        copy,
        Buffer.from(dataRootHash, 'hex'),
        `${VAULT_SEED_SEAL_LABEL}\n${family}`,
        KEY_BYTES,
      ),
    );
  } finally {
    copy.fill(0);
  }
}

export interface VaultFamilySeedSealInput {
  readonly key: Uint8Array;
  readonly family: string;
  readonly generation: string;
  readonly material: Uint8Array;
}

/**
 * `cvs1.` and base64url(nonce ‖ ciphertext ‖ tag): AES-256-GCM under a random
 * 96-bit nonce, with the label, family and generation as additional data, so
 * a blob opens only for the family and generation it was sealed for.
 */
export function sealVaultFamilySeed(input: VaultFamilySeedSealInput): string {
  const { key, family, generation, material } = input;
  if (
    !usableKey(key) ||
    !usableFamily(family) ||
    !GENERATION.test(generation) ||
    material.length === 0 ||
    NONCE_BYTES + material.length + TAG_BYTES > MAX_BODY_BYTES
  )
    throw refused();
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(additionalData(family, generation));
  const ciphertext = Buffer.concat([cipher.update(material), cipher.final()]);
  return `${ENVELOPE_PREFIX}${Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64url')}`;
}

export interface VaultFamilySeedOpenInput {
  readonly key: Uint8Array;
  readonly family: string;
  readonly generation: string;
  /** The seed's `material` as sent, as text or its UTF-8 bytes. */
  readonly envelope: string | Uint8Array;
}

/**
 * The plaintext of a `sealVaultFamilySeed` envelope. Throws on a bad prefix
 * or alphabet, non-canonical base64url, a body out of bounds, or a tag that
 * fails for this key, family and generation. The caller zero-fills the result.
 */
export function openVaultFamilySeed(input: VaultFamilySeedOpenInput): Buffer {
  const { key, family, generation } = input;
  const envelope =
    typeof input.envelope === 'string'
      ? input.envelope
      : // latin1 keeps every non-ASCII byte non-ASCII, so ENVELOPE refuses it.
        Buffer.from(input.envelope).toString('latin1');
  if (
    !usableKey(key) ||
    !usableFamily(family) ||
    !GENERATION.test(generation) ||
    envelope.length > VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH ||
    !ENVELOPE.test(envelope)
  )
    throw refused();
  const encoded = envelope.slice(ENVELOPE_PREFIX.length);
  const body = Buffer.from(encoded, 'base64url');
  if (
    body.toString('base64url') !== encoded ||
    body.length <= NONCE_BYTES + TAG_BYTES ||
    body.length > MAX_BODY_BYTES
  )
    throw refused();
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    body.subarray(0, NONCE_BYTES),
  );
  decipher.setAAD(additionalData(family, generation));
  decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
  const opened = decipher.update(
    body.subarray(NONCE_BYTES, body.length - TAG_BYTES),
  );
  try {
    decipher.final();
  } catch {
    opened.fill(0);
    throw refused();
  }
  return opened;
}
