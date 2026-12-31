import {
  readPngSize,
  readWebpSize,
  type BotImageGlyph,
  type ImageHeaderSize,
} from '@canopy/protocol/bot-glyph';
import {
  encodeAvatarCanvas,
  pickAvatarEncoding,
  type AvatarEncode,
} from './bot-avatar-encode';

/**
 * The Upload tab's untrusted-file path (CAN-9945): every file a person drops,
 * pastes or browses is sniffed, size-checked, decoded, framed and encoded
 * here and nowhere else. The output is a still, square image glyph that the
 * glyph rule (`isValidBotImageGlyph`) already accepts.
 */

export type UploadRefusal = 'unsupported' | 'too_large' | 'encode_failed';

// Fixed text: a refusal never repeats the file's name, type or contents.
export const UPLOAD_ERRORS: Readonly<Record<UploadRefusal, string>> = {
  unsupported:
    'Couldn’t use that file. Choose a PNG, JPEG, GIF, or WebP image.',
  too_large:
    'Couldn’t use that image because it’s too large. Choose a smaller one.',
  encode_failed: 'Couldn’t make an avatar from that image. Try another one.',
};

/** Largest file read at all, checked before any byte is read. */
export const UPLOAD_MAX_FILE_BYTES = 20 * 1024 * 1024;
const UPLOAD_MAX_SIDE = 16384;
const UPLOAD_MAX_PIXELS = 50_000_000;

/** What the file chooser offers; the bytes still decide (`sniffUploadImage`). */
export const UPLOAD_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif';

type UploadKind = 'png' | 'jpeg' | 'gif' | 'webp';

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

function asciiAt(bytes: Uint8Array, start: number, text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[start + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

/** The format by its first bytes: an allow-list, never the name or MIME type. */
export function sniffUploadImage(bytes: Uint8Array): UploadKind | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return 'png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) return 'gif';
  if (asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) return 'webp';
  return null;
}

function uint16BE(bytes: Uint8Array, start: number): number {
  return ((bytes[start] ?? 0) << 8) | (bytes[start + 1] ?? 0);
}

function uint16LE(bytes: Uint8Array, start: number): number {
  return (bytes[start] ?? 0) | ((bytes[start + 1] ?? 0) << 8);
}

const JPEG_STANDALONE = new Set([0x01, 0xd8, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4]);
const JPEG_SOF = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

/** JPEG: walk marker segments to the first start-of-frame. */
function jpegSize(bytes: Uint8Array): ImageHeaderSize | null {
  let index = 2;
  while (index + 9 < bytes.length) {
    const marker = bytes[index + 1] ?? 0;
    if (bytes[index] !== 0xff) {
      index += 1; // stray byte between segments, as decoders tolerate
    } else if (marker === 0xff) {
      index += 1; // fill byte
    } else if (
      JPEG_STANDALONE.has(marker) ||
      (marker >= 0xd5 && marker <= 0xd7)
    ) {
      index += 2;
    } else if (JPEG_SOF.has(marker)) {
      return {
        height: uint16BE(bytes, index + 5),
        width: uint16BE(bytes, index + 7),
      };
    } else if (marker === 0xd9 || marker === 0xda) {
      return null; // end of image or scan data before any frame header
    } else {
      const length = uint16BE(bytes, index + 2);
      if (length < 2) return null;
      index += 2 + length;
    }
  }
  return null;
}

/**
 * GIF: the logical screen widened by the first frame's image descriptor,
 * as decoders size the first frame. Walks past the colour table and any
 * extension blocks; `null` when no descriptor is found.
 */
function gifSize(bytes: Uint8Array): ImageHeaderSize | null {
  if (bytes.length < 13) return null;
  let width = uint16LE(bytes, 6);
  let height = uint16LE(bytes, 8);
  const flags = bytes[10] ?? 0;
  let index = 13 + (flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0);
  while (index < bytes.length) {
    const block = bytes[index];
    if (block === 0x2c) {
      if (index + 9 > bytes.length) return null;
      width = Math.max(
        width,
        uint16LE(bytes, index + 1) + uint16LE(bytes, index + 5),
      );
      height = Math.max(
        height,
        uint16LE(bytes, index + 3) + uint16LE(bytes, index + 7),
      );
      return { width, height };
    }
    if (block !== 0x21) return null; // trailer or junk before any frame
    index += 2; // introducer and label, then sub-blocks to a zero length
    while (index < bytes.length) {
      const length = bytes[index] ?? 0;
      index += 1 + length;
      if (length === 0) break;
    }
  }
  return null;
}

/** The size the header declares, read before any decode. */
export function uploadHeaderSize(
  bytes: Uint8Array,
  kind: UploadKind,
): ImageHeaderSize | null {
  switch (kind) {
    case 'png':
      return readPngSize(bytes);
    case 'webp':
      return readWebpSize(bytes);
    case 'gif':
      return gifSize(bytes);
    case 'jpeg':
      return jpegSize(bytes);
  }
}

function withinUploadBounds(size: ImageHeaderSize): boolean {
  return (
    size.width >= 1 &&
    size.height >= 1 &&
    size.width <= UPLOAD_MAX_SIDE &&
    size.height <= UPLOAD_MAX_SIDE &&
    size.width * size.height <= UPLOAD_MAX_PIXELS
  );
}

export type ReadUploadResult =
  | { readonly ok: true; readonly bitmap: ImageBitmap }
  | { readonly ok: false; readonly reason: UploadRefusal };

/** Decodes upright (EXIF applied); the first frame of an animated image. */
function decodeUpright(blob: Blob): Promise<ImageBitmap> {
  return createImageBitmap(blob, { imageOrientation: 'from-image' });
}

/**
 * Reads an untrusted file into a bitmap, or the refusal to show. Size, type
 * and header size are checked before the decoder sees a byte, and the
 * decoded size again before anything draws it.
 */
export async function readUploadImage(
  blob: Blob,
  decode: (blob: Blob) => Promise<ImageBitmap> = decodeUpright,
): Promise<ReadUploadResult> {
  if (blob.size > UPLOAD_MAX_FILE_BYTES)
    return { ok: false, reason: 'too_large' };
  let buffer: ArrayBuffer;
  try {
    buffer = await blob.arrayBuffer();
  } catch {
    return { ok: false, reason: 'unsupported' };
  }
  const bytes = new Uint8Array(buffer);
  const kind = sniffUploadImage(bytes);
  if (kind === null) return { ok: false, reason: 'unsupported' };
  const declared = uploadHeaderSize(bytes, kind);
  if (declared === null || declared.width < 1 || declared.height < 1)
    return { ok: false, reason: 'unsupported' };
  if (!withinUploadBounds(declared)) return { ok: false, reason: 'too_large' };
  let bitmap: ImageBitmap;
  try {
    // Decode the sniffed bytes, never the file's own declared type.
    bitmap = await decode(new Blob([buffer]));
  } catch {
    return { ok: false, reason: 'unsupported' };
  }
  if (!withinUploadBounds(bitmap)) {
    bitmap.close();
    return { ok: false, reason: 'too_large' };
  }
  return { ok: true, bitmap };
}

/** Zoom stops: 2^(stop/8), from 1× (the image covers the frame) to 8×. */
export const ZOOM_STOPS = 25;

export function zoomAt(stop: number): number {
  return 2 ** (stop / 8);
}

/** Framing state: a zoom stop and the crop centre, in source pixels. */
export interface Frame {
  readonly stop: number;
  readonly cx: number;
  readonly cy: number;
}

/** A square crop in source pixels. */
export interface Crop {
  readonly x: number;
  readonly y: number;
  readonly side: number;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** The starting frame: 1×, centred (a "cover" crop). */
export function initialFrame(width: number, height: number): Frame {
  return { stop: 0, cx: width / 2, cy: height / 2 };
}

/** The frame with its stop in range and its crop inside the image. */
export function clampFrame(frame: Frame, width: number, height: number): Frame {
  const stop = clamp(Math.round(frame.stop), 0, ZOOM_STOPS - 1);
  const half = Math.min(width, height) / zoomAt(stop) / 2;
  return {
    stop,
    cx: clamp(frame.cx, half, width - half),
    cy: clamp(frame.cy, half, height - half),
  };
}

export function frameCrop(frame: Frame, width: number, height: number): Crop {
  const { stop, cx, cy } = clampFrame(frame, width, height);
  const side = Math.min(width, height) / zoomAt(stop);
  return { x: cx - side / 2, y: cy - side / 2, side };
}

/** Moves the crop by `dx`, `dy` source pixels, keeping it inside the image. */
export function panFrame(
  frame: Frame,
  width: number,
  height: number,
  dx: number,
  dy: number,
): Frame {
  return clampFrame(
    { ...frame, cx: frame.cx + dx, cy: frame.cy + dy },
    width,
    height,
  );
}

/** The canvas encoder for a crop of `bitmap`: scaled once per side. */
function canvasEncode(bitmap: ImageBitmap, crop: Crop): AvatarEncode {
  const x = clamp(Math.floor(crop.x), 0, bitmap.width - 1);
  const y = clamp(Math.floor(crop.y), 0, bitmap.height - 1);
  const side = Math.max(
    1,
    Math.min(Math.round(crop.side), bitmap.width - x, bitmap.height - y),
  );
  return async (size, type, quality) => {
    const scaled = await createImageBitmap(bitmap, x, y, side, side, {
      resizeWidth: size,
      resizeHeight: size,
      resizeQuality: 'high',
    });
    try {
      return await encodeAvatarCanvas(size, type, quality, (context) => {
        context.drawImage(scaled, 0, 0);
      });
    } finally {
      scaled.close();
    }
  };
}

/** The framed crop as an avatar glyph, or `null` (show `encode_failed`). */
export async function encodeBotAvatar(
  bitmap: ImageBitmap,
  crop: Crop,
): Promise<BotImageGlyph | null> {
  try {
    return await pickAvatarEncoding(canvasEncode(bitmap, crop));
  } catch {
    return null;
  }
}
