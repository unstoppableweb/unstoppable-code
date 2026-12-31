import { ObjectStoreError } from './errors';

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

export function assertValidObjectPrefix(prefix: string): void {
  if (prefix.includes('\0')) {
    throw new ObjectStoreError('Invalid object prefix.', { status: 400 });
  }
}

export function lowercaseMetadata(
  metadata: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata ?? {})) {
    result[key.toLowerCase()] = value;
  }
  return result;
}
