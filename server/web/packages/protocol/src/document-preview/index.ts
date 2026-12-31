export const CLOUD_DOCUMENT_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;

export const DOCUMENT_PREVIEW_MAX_BYTES = CLOUD_DOCUMENT_PREVIEW_MAX_BYTES;

export const VIDEO_PREVIEW_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp4',
  'm4v',
  'webm',
]);

export const VIDEO_PREVIEW_MAX_BYTES = 100 * 1024 * 1024;

const VIDEO_PREVIEW_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/webm',
]);

export type DecodedPreviewKind = 'sqlite' | 'archive';

const DECODED_PREVIEW_EXTENSIONS: ReadonlyMap<string, DecodedPreviewKind> =
  new Map([
    ['sqlite', 'sqlite'],
    ['sqlite3', 'sqlite'],
    ['db', 'sqlite'],
    ['db3', 'sqlite'],
    ['zip', 'archive'],
    ['tar', 'archive'],
    ['tgz', 'archive'],
    ['gz', 'archive'],
  ]);

export function decodedPreviewKind(path: string): DecodedPreviewKind | null {
  const name = path.slice(
    Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1,
  );
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  return (
    DECODED_PREVIEW_EXTENSIONS.get(name.slice(dot + 1).toLowerCase()) ?? null
  );
}

export function documentPreviewMaxBytes(
  path: string,
  mediaType?: string,
): number {
  const extension = /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase();
  const video =
    (extension !== undefined && VIDEO_PREVIEW_EXTENSIONS.has(extension)) ||
    (mediaType !== undefined &&
      VIDEO_PREVIEW_MEDIA_TYPES.has(
        mediaType.split(';')[0].trim().toLowerCase(),
      ));
  return video ? VIDEO_PREVIEW_MAX_BYTES : DOCUMENT_PREVIEW_MAX_BYTES;
}
