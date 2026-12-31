import { randomBytes } from 'node:crypto';

export function generateSingleUseCode(): string {
  return randomBytes(32).toString('base64url');
}
