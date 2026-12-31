import { createHmac, randomBytes } from 'node:crypto';

const KEY_BYTES = 32;
let digestKey: Buffer | null = null;

export function codexProfileDigest(input: string): string {
  digestKey ??= randomBytes(KEY_BYTES);
  return createHmac('sha256', digestKey).update(input).digest('hex');
}
