import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export function mintLinkSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function hashLinkSecret(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function linkSecretsEqual(left: string, right: string): boolean {
  const a = createHash('sha256').update(left, 'utf8').digest();
  const b = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(a, b) && left.length === right.length;
}

export function isLinkSecretShape(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export const SLACK_LINK_PENDING_CAP = 5;
