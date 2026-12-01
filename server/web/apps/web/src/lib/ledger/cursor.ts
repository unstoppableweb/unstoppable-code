import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import {
  LEDGER_SYNC_LIMITS,
  type LedgerCanonicalValue,
  type LedgerMirrorReadVersion,
} from '@canopy/protocol/ledger-sync';
import { getSigningSecrets } from '@/lib/two-factor-session';
import { ledgerCursorExpired } from './errors';

/*
 * Mirror search cursors (P12): the snapshot watermark and its fingerprint,
 * the last row's sort key, a hash of the filters and a hash of what the
 * reader could read, sealed with a key derived from the server's rotating
 * secrets and bound to the reader. The watermark is a row counter over every account's entries, so a
 * cursor is opaque as well as authenticated: nothing in it can be read or
 * changed outside the server. A cursor from another reader, another search,
 * another read version, or older than ten minutes is refused, and the reader
 * searches again.
 */

const CURSOR_VERSION = 1;
/** How far another server's clock may run ahead of this one. */
const CLOCK_SKEW_MS = 60_000;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
/** Keeps cursor keys apart from every other use of the server's secrets. */
const KEY_SALT = 'canopy-ledger-search-cursor';
const KEY_INFO = `v${CURSOR_VERSION}`;

export interface LedgerMirrorCursor {
  readonly watermark: bigint;
  /** ISO time of the last row's sort column. */
  readonly at: string;
  readonly entryId: string;
  readonly filterHash: string;
  /** What the reader could read when the first page was taken. */
  readonly accessHash: string;
  /** Which versions the snapshot held for the reader on the first page. */
  readonly snapshot: string;
  /**
   * The read version the search negotiated: a version-2 page can hold global
   * scopes, which a version-1 search never continues into.
   */
  readonly readVersion: LedgerMirrorReadVersion;
  readonly issuedAtMs: number;
}

function sealingKey(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, KEY_SALT, KEY_INFO, KEY_BYTES));
}

/** Authenticated with the cursor, so it only opens for the reader it names. */
function readerBinding(readerId: number): Buffer {
  return Buffer.from(`ledger-search:${readerId}`, 'utf8');
}

export function encodeLedgerCursor(
  cursor: LedgerMirrorCursor,
  readerId: number,
): string {
  const secret = getSigningSecrets()[0];
  if (secret === undefined) {
    throw new Error('Server is not configured to seal Ledger cursors');
  }
  const payload: LedgerCanonicalValue = {
    v: CURSOR_VERSION,
    w: cursor.watermark.toString(),
    a: cursor.at,
    e: cursor.entryId,
    f: cursor.filterHash,
    x: cursor.accessHash,
    s: cursor.snapshot,
    r: cursor.readVersion,
    i: cursor.issuedAtMs,
  };
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', sealingKey(secret), nonce, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(readerBinding(readerId));
  const sealed = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString(
    'base64url',
  );
}

/** The cursor's bytes; null unless it is exactly what an encoder wrote. */
function cursorBytes(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  if (
    bytes.length <= NONCE_BYTES + TAG_BYTES ||
    bytes.toString('base64url') !== value
  ) {
    return null;
  }
  return bytes;
}

/** The sealed text, or null when this secret and reader did not seal it. */
function open(bytes: Buffer, readerId: number, secret: string): string | null {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    sealingKey(secret),
    bytes.subarray(0, NONCE_BYTES),
    { authTagLength: TAG_BYTES },
  );
  decipher.setAAD(readerBinding(readerId));
  decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
  try {
    return Buffer.concat([
      decipher.update(bytes.subarray(NONCE_BYTES, bytes.length - TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

function field(record: object, key: string): unknown {
  return Object.entries(record).find(([name]) => name === key)?.[1];
}

/** A cursor sealed before read versions existed was a version-1 search. */
function sealedReadVersion(value: unknown): LedgerMirrorReadVersion | null {
  if (value === undefined || value === 1) return 1;
  return value === 2 ? 2 : null;
}

/**
 * The cursor's position, or a `ledger_cursor_expired` refusal when it was not
 * issued to this reader for these filters and this read version within the
 * last ten minutes.
 */
export function decodeLedgerCursor(
  value: string,
  readerId: number,
  filterHash: string,
  nowMs: number,
  readVersion: LedgerMirrorReadVersion = 1,
): LedgerMirrorCursor {
  const bytes = cursorBytes(value);
  if (bytes === null) throw ledgerCursorExpired();
  let text: string | null = null;
  for (const secret of getSigningSecrets()) {
    text = open(bytes, readerId, secret);
    if (text !== null) break;
  }
  if (text === null) throw ledgerCursorExpired();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw ledgerCursorExpired();
  }
  if (typeof parsed !== 'object' || parsed === null)
    throw ledgerCursorExpired();
  const version = field(parsed, 'v');
  const watermark = field(parsed, 'w');
  const at = field(parsed, 'a');
  const entryId = field(parsed, 'e');
  const filters = field(parsed, 'f');
  const accessHash = field(parsed, 'x');
  const snapshot = field(parsed, 's');
  const sealedVersion = sealedReadVersion(field(parsed, 'r'));
  const issuedAtMs = field(parsed, 'i');
  if (
    version !== CURSOR_VERSION ||
    typeof watermark !== 'string' ||
    !/^(0|[1-9][0-9]{0,19})$/.test(watermark) ||
    typeof at !== 'string' ||
    Number.isNaN(Date.parse(at)) ||
    typeof entryId !== 'string' ||
    filters !== filterHash ||
    typeof accessHash !== 'string' ||
    typeof snapshot !== 'string' ||
    sealedVersion !== readVersion ||
    typeof issuedAtMs !== 'number' ||
    nowMs - issuedAtMs > LEDGER_SYNC_LIMITS.searchCursorLifetimeMs ||
    issuedAtMs - nowMs > CLOCK_SKEW_MS
  ) {
    throw ledgerCursorExpired();
  }
  return {
    watermark: BigInt(watermark),
    at,
    entryId,
    filterHash,
    accessHash,
    snapshot,
    readVersion,
    issuedAtMs,
  };
}
