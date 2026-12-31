import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import {
  normalizeKeyVersion,
  readMasterKey as getMasterKey,
  resolveActiveKeyVersion,
  type EncryptionEnv,
} from '../config/encryption-key';

const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DATA_KEY_BYTES = 32;

const FIELD_SEPARATOR = '\u001f';
const INFO_SEPARATOR = FIELD_SEPARATOR;

export const AAD_FIELD_SEPARATOR = FIELD_SEPARATOR;

export type { EncryptionEnv };

export interface EncryptSecretResult {
  envelope: string;
  keyVersion: string;
}

function deriveDataKey(
  masterKey: Buffer,
  salt: Buffer,
  keyVersion: string,
  aad: string,
): Buffer {
  const info = Buffer.from(`${keyVersion}${INFO_SEPARATOR}${aad}`, 'utf8');
  return Buffer.from(hkdfSync('sha256', masterKey, salt, info, DATA_KEY_BYTES));
}

export function keyedHashHex(
  input: string,
  context: string,
  env: EncryptionEnv = process.env,
  keyVersion: string = resolveActiveKeyVersion(env),
): string {
  const masterKey = getMasterKey(env, normalizeKeyVersion(keyVersion));
  const macKey = Buffer.from(
    hkdfSync(
      'sha256',
      masterKey,
      Buffer.alloc(0),
      Buffer.from(`hmac${INFO_SEPARATOR}${context}`, 'utf8'),
      DATA_KEY_BYTES,
    ),
  );
  return createHmac('sha256', macKey).update(input, 'utf8').digest('hex');
}

export function encryptSecret(
  plaintext: string,
  aad: string,
  env: EncryptionEnv = process.env,
): EncryptSecretResult {
  const keyVersion = resolveActiveKeyVersion(env);
  const masterKey = getMasterKey(env, keyVersion);
  const salt = randomBytes(SALT_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  const dataKey = deriveDataKey(masterKey, salt, keyVersion, aad);

  const cipher = createCipheriv('aes-256-gcm', dataKey, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  const envelope = Buffer.concat([salt, nonce, tag, ciphertext]).toString(
    'base64',
  );
  return { envelope, keyVersion };
}

export function decryptSecret(
  envelope: string,
  keyVersion: string,
  aad: string,
  env: EncryptionEnv = process.env,
): string {
  const normalizedVersion = normalizeKeyVersion(keyVersion);
  const masterKey = getMasterKey(env, normalizedVersion);
  const buffer = Buffer.from(envelope, 'base64');
  const minLength = SALT_BYTES + NONCE_BYTES + TAG_BYTES;
  if (buffer.length < minLength) {
    throw new Error('Malformed secret envelope');
  }

  const salt = buffer.subarray(0, SALT_BYTES);
  const nonce = buffer.subarray(SALT_BYTES, SALT_BYTES + NONCE_BYTES);
  const tag = buffer.subarray(
    SALT_BYTES + NONCE_BYTES,
    SALT_BYTES + NONCE_BYTES + TAG_BYTES,
  );
  const ciphertext = buffer.subarray(SALT_BYTES + NONCE_BYTES + TAG_BYTES);

  const dataKey = deriveDataKey(masterKey, salt, normalizedVersion, aad);
  const decipher = createDecipheriv('aes-256-gcm', dataKey, nonce);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString('utf8');
}

export function getActiveKeyVersion(env: EncryptionEnv = process.env): string {
  return resolveActiveKeyVersion(env);
}

export function isEncryptionConfigured(
  env: EncryptionEnv = process.env,
): boolean {
  try {
    getMasterKey(env, resolveActiveKeyVersion(env));
    return true;
  } catch {
    return false;
  }
}
