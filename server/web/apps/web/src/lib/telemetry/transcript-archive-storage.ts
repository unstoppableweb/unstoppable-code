import { createHash } from 'node:crypto';
import { getObjectStore } from '@/lib/object-storage';
import { isPreconditionFailure } from '@/lib/object-storage/errors';

const CONTENT_HASH_METADATA_KEY = 'transcript-content-sha256';
export const MAX_TRANSCRIPT_ARCHIVE_OBJECT_BYTES = 64 * 1024 * 1024;
export const TRANSCRIPT_ARCHIVE_RECORD_JSONL_OVERHEAD_BYTES = Buffer.byteLength(
  `${JSON.stringify({ externalId: '', encryptedBody: '' })}\n`,
);

export interface TranscriptArchiveRecord {
  externalId: string;
  encryptedBody: string;
}

export function encodeTranscriptArchive(
  records: readonly TranscriptArchiveRecord[],
  maxBytes = MAX_TRANSCRIPT_ARCHIVE_OBJECT_BYTES,
): Buffer {
  const lines: string[] = [];
  let encodedBytes = 0;
  for (const record of records) {
    const line = `${JSON.stringify(record)}\n`;
    encodedBytes += Buffer.byteLength(line);
    if (encodedBytes > maxBytes) {
      const label =
        maxBytes === MAX_TRANSCRIPT_ARCHIVE_OBJECT_BYTES
          ? '64 MiB'
          : `${maxBytes} byte`;
      throw new Error(`Transcript archive object exceeds the ${label} limit.`);
    }
    lines.push(line);
  }
  return Buffer.from(lines.join(''));
}

export function decodeTranscriptArchive(
  contents: Buffer,
): TranscriptArchiveRecord[] {
  if (contents.byteLength > MAX_TRANSCRIPT_ARCHIVE_OBJECT_BYTES) {
    throw new Error('Transcript archive object exceeds the 64 MiB limit.');
  }
  const records: TranscriptArchiveRecord[] = [];
  for (const line of contents.toString('utf8').split('\n')) {
    if (line.length === 0) continue;
    const parsed: unknown = JSON.parse(line);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('externalId' in parsed) ||
      !('encryptedBody' in parsed) ||
      typeof parsed.externalId !== 'string' ||
      typeof parsed.encryptedBody !== 'string'
    ) {
      throw new Error('Invalid transcript archive record.');
    }
    records.push({
      externalId: parsed.externalId,
      encryptedBody: parsed.encryptedBody,
    });
  }
  return records;
}

export async function writeTranscriptArchiveObject(
  objectKey: string,
  records: readonly TranscriptArchiveRecord[],
): Promise<{ contentHash: string; size: number }> {
  const contents = encodeTranscriptArchive(records);
  const contentHash = createHash('sha256').update(contents).digest('hex');
  const store = await getObjectStore('transcripts');
  try {
    await store.put(objectKey, contents, {
      contentType: 'application/x-ndjson',
      metadata: { [CONTENT_HASH_METADATA_KEY]: contentHash },
      ifAbsent: true,
    });
  } catch (error) {
    if (!isPreconditionFailure(error)) throw error;
    const existing = await store.head(objectKey);
    if (
      existing.sizeBytes !== contents.byteLength ||
      existing.metadata[CONTENT_HASH_METADATA_KEY] !== contentHash
    ) {
      throw new Error('Transcript archive object verification failed.');
    }
  }
  return { contentHash, size: contents.byteLength };
}

export async function readTranscriptArchiveObject(
  objectKey: string,
): Promise<TranscriptArchiveRecord[]> {
  const contents = await (await getObjectStore('transcripts')).get(objectKey);
  return decodeTranscriptArchive(contents);
}

export async function deleteTranscriptArchiveObject(
  objectKey: string,
): Promise<void> {
  await (await getObjectStore('transcripts')).delete(objectKey);
}
