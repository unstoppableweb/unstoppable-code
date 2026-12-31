import 'server-only';

export const CLOUD_RUN_REDACTION_MIN_LENGTH = 6;

export interface CloudRunRedactionGuard {
  carriesSecret(value: unknown): boolean;
  bytesCarrySecret(bytes: Uint8Array): boolean;
}

function stringsOf(value: unknown, visit: (text: string) => boolean): boolean {
  if (typeof value === 'string') return visit(value);
  if (Array.isArray(value))
    return value.some((entry) => stringsOf(entry, visit));
  if (typeof value === 'object' && value !== null)
    return Object.entries(value).some(
      ([key, entry]) => visit(key) || stringsOf(entry, visit),
    );
  return false;
}

export function createCloudRunRedactionGuard(
  secretValues: Iterable<string>,
): CloudRunRedactionGuard {
  const values = [...new Set(secretValues)].filter(
    (value) => value.length >= CLOUD_RUN_REDACTION_MIN_LENGTH,
  );
  const encoded = values.map((value) => Buffer.from(value, 'utf8'));
  const carries = (text: string): boolean =>
    values.some((value) => text.includes(value));
  return {
    carriesSecret: (value) => values.length > 0 && stringsOf(value, carries),
    bytesCarrySecret: (bytes) => {
      if (encoded.length === 0) return false;
      const buffer = Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      return encoded.some((value) => buffer.includes(value));
    },
  };
}

export const NO_CLOUD_RUN_SECRETS: CloudRunRedactionGuard =
  createCloudRunRedactionGuard([]);

export class CloudRunRedactionError extends Error {
  readonly name = 'CloudRunRedactionError';
  constructor(readonly what: string) {
    super(`The ${what} carries a secret value of its run and was not stored.`);
  }
}
