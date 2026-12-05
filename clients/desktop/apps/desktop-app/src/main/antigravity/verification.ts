import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { isUint8Array } from 'node:util/types';
import {
  readAntigravityVerification,
  type AntigravityVerification,
} from '@canopy/protocol/session-recovery';

const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PAYLOAD = 16_384;

// 1.5.17 stores a serialized CortexStep, not a JSON record. Never search
// the entire payload: sibling fields include prose, headers and a stack.
function field(
  bytes: Uint8Array,
  wanted: number,
): Uint8Array | number | undefined {
  let offset = 0;
  function varint(): number {
    let n = 0;
    for (let i = 0; i < 10; i++) {
      const b = bytes[offset++];
      if (b === undefined) break;
      n += (b & 127) * 2 ** (7 * i);
      if (b < 128) return n;
    }
    throw new Error('Invalid native verification record');
  }
  while (offset < bytes.length) {
    const tag = varint();
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      const value = varint();
      if (number === wanted) return value;
    } else if (wire === 2) {
      const length = varint();
      const start = offset;
      offset += length;
      if (offset > bytes.length) return undefined;
      if (number === wanted) return bytes.subarray(start, offset);
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4;
    } else return undefined;
  }
  return undefined;
}

function message(
  bytes: Uint8Array | undefined,
  number: number,
): Uint8Array | undefined {
  const value = bytes && field(bytes, number);
  return isUint8Array(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function verification(body: Uint8Array): AntigravityVerification | undefined {
  const response: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(body),
  );
  if (!isRecord(response) || !isRecord(response.error)) return undefined;
  const { code, status, details } = response.error;
  if (code !== 403 || status !== 'PERMISSION_DENIED' || !Array.isArray(details))
    return undefined;
  for (const detail of details) {
    if (
      isRecord(detail) &&
      detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' &&
      detail.reason === 'VALIDATION_REQUIRED' &&
      detail.domain === 'cloudcode-pa.googleapis.com'
    ) {
      const url = isRecord(detail.metadata)
        ? detail.metadata.validation_url
        : undefined;
      return readAntigravityVerification({ url });
    }
  }
  return undefined;
}

export async function readAntigravityTurnVerification(
  profile: string,
  sessionId: string,
  started: number,
  ended: number,
): Promise<AntigravityVerification | undefined> {
  if (!SESSION_ID.test(sessionId)) return undefined;
  const runtime = join(profile, 'antigravity-cli');
  const conversations = join(runtime, 'conversations');
  const file = join(conversations, sessionId + '.db');
  try {
    for (const directory of [profile, runtime, conversations]) {
      if (!(await lstat(directory)).isDirectory()) return undefined;
    }
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1) return undefined;
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db
        .prepare(
          `
        SELECT substr(metadata, 1, 24) AS meta,
               CASE WHEN step_type = 17 AND status = 3 AND step_format = 0
                         AND length(step_payload) <= ? THEN step_payload END AS payload
        FROM steps ORDER BY idx DESC LIMIT 1
      `,
        )
        .get(MAX_PAYLOAD);
      if (!row || !isUint8Array(row.meta) || !isUint8Array(row.payload))
        return undefined;
      // Metadata field 1 is the step's creation Timestamp (seconds, nanos).
      const timestamp = message(row.meta, 1);
      if (!timestamp) return undefined;
      const seconds = field(timestamp, 1);
      const nanos = field(timestamp, 2) ?? 0;
      if (
        typeof seconds !== 'number' ||
        typeof nanos !== 'number' ||
        nanos >= 1e9
      )
        return undefined;
      const ms = seconds * 1000 + Math.floor(nanos / 1e6);
      // Date.now() is rounded to milliseconds. A record in the starting
      // millisecond could precede this prompt.
      if (ms <= started || ms > ended) return undefined;
      const body = message(message(message(row.payload, 24), 3), 5);
      return body ? verification(body) : undefined;
    } finally {
      db.close();
    }
  } catch {
    // Optional, provider-owned format. Missing, busy or unrecognized data
    // cannot turn streamed assistant content into an account action.
    return undefined;
  }
}
