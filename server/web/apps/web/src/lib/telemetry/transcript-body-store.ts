import type { TelemetryEnv } from './secret-encryption';
import { readTranscriptArchiveObject } from './transcript-archive-storage';

export interface StoredTranscriptBodyRow {
  externalId: string;
  encryptedBody: string | null;
  bodyArchiveKey: string | null;
}

async function readWithRetry(objectKey: string): Promise<Map<string, string>> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return new Map(
        (await readTranscriptArchiveObject(objectKey)).map((record) => [
          record.externalId,
          record.encryptedBody,
        ]),
      );
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof Error) throw lastError;
  throw new Error(
    `Failed to read transcript archive ${objectKey}: ${String(lastError)}`,
    { cause: lastError },
  );
}

/** Cache of archive object reads, keyed by object key. */
export type TranscriptArchiveReadCache = Map<
  string,
  Promise<Map<string, string>>
>;

/** An archive object was read but does not hold the turn its row points to. */
export class TranscriptArchiveTurnMissingError extends Error {
  readonly objectKey: string;
  readonly externalId: string;

  constructor(objectKey: string, externalId: string) {
    super(`Transcript archive ${objectKey} is missing turn ${externalId}.`);
    this.name = 'TranscriptArchiveTurnMissingError';
    this.objectKey = objectKey;
    this.externalId = externalId;
  }
}

/** One row's settled body: loaded, or permanently missing from its archive. */
export type SettledTurnBody<T> =
  | { row: T; missing?: false }
  | { row: T; missing: true };

/**
 * The archive object a row's body is read from, or `null` when the row
 * carries its body (hot) or has none.
 */
export function archivedBodyKey(row: StoredTranscriptBodyRow): string | null {
  // Rows read without the column carry `undefined`.
  return row.encryptedBody === null ? (row.bodyArchiveKey ?? null) : null;
}

async function loadOne<T extends StoredTranscriptBodyRow>(
  row: T,
  cache: TranscriptArchiveReadCache,
): Promise<T> {
  const archiveKey = archivedBodyKey(row);
  if (archiveKey === null) return row;
  let archived = cache.get(archiveKey);
  if (!archived) {
    archived = readWithRetry(archiveKey);
    cache.set(archiveKey, archived);
  }
  const encryptedBody = (await archived).get(row.externalId);
  if (encryptedBody === undefined) {
    throw new TranscriptArchiveTurnMissingError(archiveKey, row.externalId);
  }
  return { ...row, encryptedBody };
}

/** Resolve archived envelopes without opening another database connection. */
export async function loadTurnBodies<T extends StoredTranscriptBodyRow>(
  rows: readonly T[],
  _env: TelemetryEnv = process.env,
  cache: TranscriptArchiveReadCache = new Map(),
): Promise<T[]> {
  void _env;
  return Promise.all(rows.map((row) => loadOne(row, cache)));
}

/**
 * Like `loadTurnBodies`, but a turn missing from its archive object settles as
 * `missing` instead of rejecting the batch. A storage error after retries
 * still rejects.
 */
export async function loadTurnBodiesSettled<T extends StoredTranscriptBodyRow>(
  rows: readonly T[],
  cache: TranscriptArchiveReadCache = new Map(),
): Promise<SettledTurnBody<T>[]> {
  return Promise.all(
    rows.map(async (row): Promise<SettledTurnBody<T>> => {
      try {
        return { row: await loadOne(row, cache) };
      } catch (error) {
        if (error instanceof TranscriptArchiveTurnMissingError) {
          return { row, missing: true };
        }
        throw error;
      }
    }),
  );
}
