import {
  CLOUD_ATTACHMENT_MAX_BYTES,
  CLOUD_ATTACHMENT_MEDIA_TYPES,
  isCloudAttachmentFilename,
  isCloudAttachmentMediaType,
  mediaTypeForAttachmentFilename,
  type CloudAttachmentMediaType,
} from '@canopy/protocol/cloud-attachments';
import type { FilePreviewResponse } from '@canopy/desktop-shared/types';

const PATH_PREFIX = 'web-core-attachment:';

export const CLOUD_ATTACHMENT_ACCEPT = CLOUD_ATTACHMENT_MEDIA_TYPES.join(',');

export function cloudAttachmentPath(
  attachmentId: string,
  filename: string,
): string {
  return `${PATH_PREFIX}${attachmentId}/${filename}`;
}

export function isCloudAttachmentPath(path: string): boolean {
  return path.startsWith(PATH_PREFIX);
}

export function cloudAttachmentIdOfPath(path: string): string | null {
  if (!isCloudAttachmentPath(path)) return null;
  const rest = path.slice(PATH_PREFIX.length);
  const slash = rest.indexOf('/');
  const id = slash < 0 ? rest : rest.slice(0, slash);
  return id.length > 0 ? id : null;
}

export function cloudAttachmentMediaType(file: {
  readonly name: string;
  readonly type: string;
}): CloudAttachmentMediaType | null {
  return isCloudAttachmentMediaType(file.type)
    ? file.type
    : mediaTypeForAttachmentFilename(file.name);
}

export function cloudAttachmentRefusal(file: {
  readonly name: string;
  readonly size: number;
  readonly type: string;
}): string | null {
  if (!isCloudAttachmentFilename(file.name))
    return 'Attachment filename is not supported';
  if (file.size === 0) return 'Attachment is empty';
  if (file.size > CLOUD_ATTACHMENT_MAX_BYTES) return 'Attachment is too large';
  if (cloudAttachmentMediaType(file) === null)
    return 'Attachment type is not supported';
  return null;
}

export const CLOUD_ATTACHMENT_LIMIT_MESSAGE =
  'Attach up to eight files per message. Remove a file before adding more.';

export function screenCloudAttachmentFiles(
  files: readonly File[],
  room: number,
): {
  readonly accepted: { file: File; mediaType: CloudAttachmentMediaType }[];
  readonly problems: string[];
} {
  const problems: string[] = [];
  const takeable = files.flatMap((file) => {
    const refusal = cloudAttachmentRefusal(file);
    const mediaType = cloudAttachmentMediaType(file);
    if (refusal === null && mediaType !== null) return [{ file, mediaType }];
    problems.push(
      `${file.name}: ${refusal ?? 'Attachment type is not supported'}`,
    );
    return [];
  });
  const kept = Math.max(0, room);
  if (takeable.length > kept) problems.push(CLOUD_ATTACHMENT_LIMIT_MESSAGE);
  return { accepted: takeable.slice(0, kept), problems };
}

const TEXT_PREVIEW_BYTES = 64 * 1024;
const MAX_PREVIEWS = 32;
const previews = new Map<string, FilePreviewResponse>();

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
}

export function rememberCloudAttachmentPreview(
  path: string,
  file: {
    readonly filename: string;
    readonly mediaType: CloudAttachmentMediaType;
    readonly bytes: Uint8Array;
  },
): void {
  const { filename, mediaType, bytes } = file;
  const textual =
    mediaType.startsWith('text/') || mediaType === 'application/json';
  const shown = textual ? bytes.subarray(0, TEXT_PREVIEW_BYTES) : bytes;
  const preview: FilePreviewResponse = {
    kind: mediaType.startsWith('image/')
      ? 'image'
      : mediaType === 'text/markdown'
        ? 'markdown'
        : textual
          ? 'text'
          : 'unsupported',
    content: mediaType.startsWith('image/')
      ? `data:${mediaType};base64,${base64(bytes)}`
      : textual
        ? new TextDecoder().decode(shown)
        : '',
    filename,
    sizeBytes: bytes.byteLength,
    truncated: textual && shown.byteLength < bytes.byteLength,
    modifiedAtMs: 0,
  };
  previews.delete(path);
  previews.set(path, preview);
  for (const oldest of previews.keys()) {
    if (previews.size <= MAX_PREVIEWS) break;
    previews.delete(oldest);
  }
}

const MAX_SOURCES = 64;
const sources = new Map<string, File>();

export function rememberCloudAttachmentSource(path: string, file: File): void {
  sources.delete(path);
  sources.set(path, file);
  for (const oldest of sources.keys()) {
    if (sources.size <= MAX_SOURCES) break;
    sources.delete(oldest);
  }
}

export function cloudAttachmentSource(path: string): File | undefined {
  return sources.get(path);
}

export function cloudAttachmentPreview(
  path: string,
): FilePreviewResponse | undefined {
  if (!isCloudAttachmentPath(path)) return undefined;
  const filename = path.slice(path.lastIndexOf('/') + 1);
  return (
    previews.get(path) ?? {
      kind: 'unsupported',
      content: '',
      filename,
      sizeBytes: 0,
      truncated: false,
      modifiedAtMs: 0,
    }
  );
}
