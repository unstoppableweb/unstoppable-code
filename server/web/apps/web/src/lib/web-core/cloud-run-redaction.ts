// ---------------------------------------------------------------------------
// The redaction guard for what a cloud runner sends the web core (CAN-6170,
// plan CP-20).
//
// A runner's host masks known secret values before they leave a step (the
// engine masks values of six characters or more). The web core does not rely
// on that: before it records anything a runner sent, as an event, a log chunk,
// an artifact or a checkpoint, it looks for the secret values it knows for
// the run and rejects whatever carries one. A rejected event is recorded
// without its content, so the log still shows where something was dropped.
//
// The values come from whoever handed them to the incarnation: its relay
// token at provisioning (CP-19), hosted secrets (CP-27) and its proxy key
// (CP-68). The guard keeps them in memory only.
// ---------------------------------------------------------------------------

import 'server-only';

/** Shorter values are not looked for, as the engine does not mask them. */
export const CLOUD_RUN_REDACTION_MIN_LENGTH = 6;

/** Looks for a run's known secret values in what its runner sent. */
export interface CloudRunRedactionGuard {
  /** Whether any string in `value`, at any depth, carries a known value. */
  carriesSecret(value: unknown): boolean;
  /** Whether raw bytes, read as UTF-8, carry a known value. */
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

/** A guard that knows no values, for a run the web core handed none. */
export const NO_CLOUD_RUN_SECRETS: CloudRunRedactionGuard =
  createCloudRunRedactionGuard([]);

/** What a cloud run record refused, by the guard. */
export class CloudRunRedactionError extends Error {
  readonly name = 'CloudRunRedactionError';
  constructor(readonly what: string) {
    super(`The ${what} carries a secret value of its run and was not stored.`);
  }
}
