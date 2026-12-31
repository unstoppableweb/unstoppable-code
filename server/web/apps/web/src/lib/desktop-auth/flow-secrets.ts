import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { hashApiKey } from '@/lib/api-keys';

const FLOW_SECRET_BYTES = 32;
const ENCRYPTION_INFO = 'desktop-auth-flow-session';

export const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

export class FlowSecretError extends Error {
  constructor() {
    super('Desktop sign-in secret is invalid');
    this.name = 'FlowSecretError';
  }
}

export function generateFlowSecret(): string {
  return randomBytes(FLOW_SECRET_BYTES).toString('base64url');
}

export function hashFlowSecret(value: string): string {
  return hashApiKey(value);
}

export function flowSecretMatches(value: string, storedHash: string): boolean {
  const derived = Buffer.from(hashApiKey(value));
  const stored = Buffer.from(storedHash);
  return derived.length === stored.length && timingSafeEqual(derived, stored);
}

export function verifierMatchesChallenge(
  verifier: string,
  challenge: string,
): boolean {
  if (!PKCE_VERIFIER_PATTERN.test(verifier)) return false;
  const derived = Buffer.from(
    createHash('sha256').update(verifier).digest('base64url'),
  );
  const stored = Buffer.from(challenge);
  return derived.length === stored.length && timingSafeEqual(derived, stored);
}

function encryptionKey(): Buffer {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error('BETTER_AUTH_SECRET is required for desktop sign-in');
  }
  return createHash('sha256').update(secret).update(ENCRYPTION_INFO).digest();
}

export function encryptFlowCredential(value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(value, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

export function decryptFlowCredential(value: string): string {
  const parts = value.split('.');
  if (parts.length !== 3) throw new FlowSecretError();
  const [iv, tag, ciphertext] = parts;
  const key = encryptionKey();
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(iv, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new FlowSecretError();
  }
}
