import type { Readable, Writable } from 'node:stream';
import {
  getObjectStore,
  isObjectStoreAvailable,
  type ObjectStore,
} from '@/lib/object-storage';

/**
 * Organization transcript exports share the private transcript archive bucket
 * under their own prefix, so the archiver (`transcripts/...`) and the export
 * worker never touch each other's objects (docs/web-transcript-body-tiering.md).
 * Objects are encrypted by the app before upload and are never exposed through
 * a signed URL.
 */
export const TRANSCRIPT_EXPORT_PREFIX = 'organization-transcript-exports/';

/**
 * False without a transcript store (no `GCS_TRANSCRIPT_ARCHIVE_BUCKET` on GCS;
 * no `CANOPY_STORAGE_TRANSCRIPTS_ENABLED` on local and S3): exports are
 * unavailable, browsing still works.
 */
export function isTranscriptExportStorageConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isObjectStoreAvailable('transcripts', env);
}

/** Attempt-scoped, so a retry never collides with a crashed attempt's finished object. */
export function transcriptExportObjectKey(
  orgExternalId: string,
  exportExternalId: string,
  attempt: number,
): string {
  return `${TRANSCRIPT_EXPORT_PREFIX}${orgExternalId}/${exportExternalId}-${attempt}.zip.enc`;
}

async function exportStore(objectKey: string): Promise<ObjectStore> {
  if (!objectKey.startsWith(TRANSCRIPT_EXPORT_PREFIX)) {
    throw new Error('Not a transcript export object key.');
  }
  return getObjectStore('transcripts');
}

/** A resumable streaming write that never overwrites an existing object. */
export async function createTranscriptExportWriteStream(
  objectKey: string,
): Promise<Writable> {
  return (await exportStore(objectKey)).createWriteStream(objectKey, {
    contentType: 'application/octet-stream',
    ifAbsent: true,
  });
}

/** A streaming read; destroy it on client abort. */
export async function createTranscriptExportReadStream(
  objectKey: string,
): Promise<Readable> {
  return (await exportStore(objectKey)).createReadStream(objectKey, {
    validate: false,
  });
}

export async function deleteTranscriptExportObject(
  objectKey: string,
): Promise<void> {
  await (await exportStore(objectKey)).delete(objectKey);
}

export interface TranscriptExportObject {
  objectKey: string;
  updatedAt: Date | null;
}

/** Every object under the export prefix, for the orphan sweep. */
export async function listTranscriptExportObjects(): Promise<
  TranscriptExportObject[]
> {
  const objects = await (
    await getObjectStore('transcripts')
  ).list(TRANSCRIPT_EXPORT_PREFIX);
  return objects.map((object) => ({
    objectKey: object.key,
    updatedAt: object.updatedAt ?? object.createdAt,
  }));
}
