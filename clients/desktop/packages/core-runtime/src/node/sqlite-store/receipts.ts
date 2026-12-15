import type { DatabaseSync } from 'node:sqlite';
import { recordRefusedPromise } from './callback-result';
import { canonicalJson } from './canonical-value';
import type { SqliteStoreStatements } from './definition';
import { SqliteStoreError } from './errors';

const RECEIPT_TABLE = 'canopy_store_receipts';
const DIGEST_FORMAT = /^[0-9a-f]{64}$/;

export function createReceiptTable(db: DatabaseSync): void {
  db.exec(
    `CREATE TABLE main.${RECEIPT_TABLE} (
      idempotency_key TEXT PRIMARY KEY,
      method TEXT NOT NULL,
      digest TEXT NOT NULL,
      result TEXT NOT NULL,
      committed_at INTEGER NOT NULL
    ) STRICT`,
  );
  db.exec(
    `CREATE INDEX main.${RECEIPT_TABLE}_by_time ON ${RECEIPT_TABLE} (committed_at)`,
  );
}

export function isIdempotencyKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 200 &&
    !/\p{Surrogate}/u.test(value)
  );
}

interface SqliteStoreReceipt {
  readonly method: string;
  readonly digest: string;
  readonly resultJson: string;
}

function damagedReceipt(): never {
  throw new SqliteStoreError('STORE_DAMAGED', undefined, { step: 'receipt' });
}

export function readReceipt(
  statements: SqliteStoreStatements,
  key: string,
): SqliteStoreReceipt | undefined {
  const row = statements.get(
    `SELECT method, digest, result FROM main.${RECEIPT_TABLE} WHERE idempotency_key = ?`,
    key,
  );
  if (row === undefined) return undefined;
  const method = row['method'];
  const digest = row['digest'];
  const resultJson = row['result'];
  if (
    typeof method !== 'string' ||
    typeof digest !== 'string' ||
    !DIGEST_FORMAT.test(digest) ||
    typeof resultJson !== 'string'
  ) {
    return damagedReceipt();
  }
  return { method, digest, resultJson };
}

export function replayReceipt(
  receipt: SqliteStoreReceipt,
  method: string,
  digest: string,
): unknown {
  if (receipt.digest !== digest)
    throw new SqliteStoreError('IDEMPOTENCY_KEY_REUSED');
  if (receipt.method !== method) return damagedReceipt();
  try {
    const value: unknown = JSON.parse(receipt.resultJson);
    if (canonicalJson(value) === receipt.resultJson) return value;
  } catch {
    return damagedReceipt();
  }
  return damagedReceipt();
}

export function encodeReceiptResult(value: unknown): {
  readonly json: string;
  readonly result: unknown;
} {
  try {
    const json = canonicalJson(value, recordRefusedPromise);
    const result: unknown = JSON.parse(json);
    return { json, result };
  } catch {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, {
      step: 'receipt_result',
    });
  }
}

export function writeReceipt(
  statements: SqliteStoreStatements,
  key: string,
  receipt: SqliteStoreReceipt,
  committedAtMs: number,
): void {
  statements.run(
    `INSERT INTO main.${RECEIPT_TABLE} (idempotency_key, method, digest, result, committed_at) VALUES (?, ?, ?, ?, ?)`,
    key,
    receipt.method,
    receipt.digest,
    receipt.resultJson,
    committedAtMs,
  );
}
