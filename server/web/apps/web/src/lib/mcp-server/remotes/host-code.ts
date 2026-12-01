import { randomBytes } from 'node:crypto';

const HOST_CODE_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const HOST_CODE_PATTERN = /^[0-9abcdefghjkmnpqrstvwxyz]{10}$/;

/** An opaque, random identifier: never derived from account or device data. */
export function generateHostCode(): string {
  return Array.from(
    randomBytes(10),
    (byte) => HOST_CODE_ALPHABET[byte & 31],
  ).join('');
}

export function isHostCode(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 10 &&
    HOST_CODE_PATTERN.test(value)
  );
}
