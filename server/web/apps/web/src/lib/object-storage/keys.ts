import { ObjectStoreError } from './errors';

/**
 * Rejects a key every backend refuses, before any I/O: empty, containing a
 * NUL byte, or with an empty, `.` or `..` segment.
 */
export function assertValidObjectKey(key: string): void {
  if (!isValidObjectKey(key)) {
    throw new ObjectStoreError('Invalid object key.', { status: 400 });
  }
}

export function isValidObjectKey(key: string): boolean {
  if (key.length === 0 || key.includes('\0')) return false;
  return key
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** A list prefix may end inside a segment, but never holds a NUL byte. */
export function assertValidObjectPrefix(prefix: string): void {
  if (prefix.includes('\0')) {
    throw new ObjectStoreError('Invalid object prefix.', { status: 400 });
  }
}

/** Custom metadata with every key lowercased. */
export function lowercaseMetadata(
  metadata: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata ?? {})) {
    result[key.toLowerCase()] = value;
  }
  return result;
}
