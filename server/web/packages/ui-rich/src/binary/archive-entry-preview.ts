import {
  ARCHIVE_IMAGE_MAX_PIXELS,
  ARCHIVE_TEXT_PREVIEW_MAX_BYTES,
  type ArchiveEntryPreview,
} from './binary-preview-protocol';
import { imageDimensions } from './image-dimensions';

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function textOf(
  bytes: Uint8Array,
): { text: string; truncated: boolean } | null {
  const truncated = bytes.length > ARCHIVE_TEXT_PREVIEW_MAX_BYTES;
  let end = Math.min(bytes.length, ARCHIVE_TEXT_PREVIEW_MAX_BYTES);
  if (truncated) {
    let lead = end;
    while (lead > end - 4 && lead > 0 && (bytes[lead] & 0xc0) === 0x80)
      lead -= 1;
    end = lead;
  }
  const slice = bytes.subarray(0, end);
  if (slice.includes(0)) return null;
  try {
    const text = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: false,
    }).decode(slice);
    return { text, truncated };
  } catch {
    return null;
  }
}

export function archiveEntryPreview(
  path: string,
  bytes: Uint8Array,
): ArchiveEntryPreview {
  const extension = extensionOf(path);
  if (extension === 'svg' || extension === 'svgz')
    return { type: 'none', reason: 'svg' };
  const mediaType = IMAGE_TYPES[extension];
  if (mediaType !== undefined) {
    const dimensions = imageDimensions(bytes);
    if (
      dimensions === null ||
      dimensions.mediaType !== mediaType ||
      dimensions.width < 1 ||
      dimensions.height < 1
    )
      return { type: 'none', reason: 'image-unreadable' };
    if (dimensions.width * dimensions.height > ARCHIVE_IMAGE_MAX_PIXELS)
      return { type: 'none', reason: 'image-too-large' };
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    return {
      type: 'image',
      bytes: copy.buffer,
      mediaType,
      width: dimensions.width,
      height: dimensions.height,
    };
  }
  const text = textOf(bytes);
  return text === null
    ? { type: 'none', reason: 'not-text' }
    : { type: 'text', ...text };
}
