import type { Readable, Writable } from 'node:stream';
import {
  getObjectStore,
  isObjectStoreAvailable,
  type ObjectStore,
} from '@/lib/object-storage';

export const TRANSCRIPT_EXPORT_PREFIX = 'organization-transcript-exports/';

export function isTranscriptExportStorageConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isObjectStoreAvailable('transcripts', env);
}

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

export async function createTranscriptExportWriteStream(
  objectKey: string,
): Promise<Writable> {
  return (await exportStore(objectKey)).createWriteStream(objectKey, {
    contentType: 'application/octet-stream',
    ifAbsent: true,
  });
}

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
