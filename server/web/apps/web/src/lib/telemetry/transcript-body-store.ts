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

export type TranscriptArchiveReadCache = Map<
  string,
  Promise<Map<string, string>>
>;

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

export type SettledTurnBody<T> =
  | { row: T; missing?: false }
  | { row: T; missing: true };

export function archivedBodyKey(row: StoredTranscriptBodyRow): string | null {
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

export async function loadTurnBodies<T extends StoredTranscriptBodyRow>(
  rows: readonly T[],
  _env: TelemetryEnv = process.env,
  cache: TranscriptArchiveReadCache = new Map(),
): Promise<T[]> {
  void _env;
  return Promise.all(rows.map((row) => loadOne(row, cache)));
}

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
