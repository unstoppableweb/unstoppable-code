import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** 32 random bytes, base64url: state, nonce and connect intent values. */
export function mintLinkSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** SHA-256 hex of a link secret; only the hash is ever stored. */
export function hashLinkSecret(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Constant-time equality of two secrets of any length. */
export function linkSecretsEqual(left: string, right: string): boolean {
  const a = createHash('sha256').update(left, 'utf8').digest();
  const b = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(a, b) && left.length === right.length;
}

/** Shape check for a secret before any lookup: base64url, 43 characters. */
export function isLinkSecretShape(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** At most this many unexpired attempts or intents per person (soft bound). */
export const SLACK_LINK_PENDING_CAP = 5;
