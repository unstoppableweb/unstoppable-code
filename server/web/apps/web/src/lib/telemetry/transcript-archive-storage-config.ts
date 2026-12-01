export interface TranscriptArchiveStorageConfig {
  bucket: string;
}

export function getTranscriptArchiveStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
): TranscriptArchiveStorageConfig {
  const bucket = env.GCS_TRANSCRIPT_ARCHIVE_BUCKET?.trim();
  if (!bucket) throw new Error('GCS_TRANSCRIPT_ARCHIVE_BUCKET must be set.');
  return { bucket };
}
