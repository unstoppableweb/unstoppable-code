import type { SidebarItemGroupColor } from './sidebar/sidebar-item-groups';

/** User-picked identity color, never a host path or a CSS expression. */
export type BotColor =
  | { readonly kind: 'theme'; readonly key: SidebarItemGroupColor }
  | { readonly kind: 'custom'; readonly hex: string };

/** The icon avatars there are: the picker's, and all an agent may propose. */
export const BOT_ICON_NAMES = [
  'rocket',
  'bug',
  'code',
  'boxes',
  'file-search',
  'chart',
  'line-chart',
  'calendar-clock',
  'clock',
  'mail',
  'bell',
  'laptop',
  'bot',
  'brain',
  'sparkles',
  'eye',
  'shield',
  'shield-check',
  'lock',
  'globe',
  'cloud',
  'sun',
  'moon',
  'star',
  'camera',
] as const;
export type BotIconName = (typeof BOT_ICON_NAMES)[number];

/** Image formats a Bot avatar may use: an allow-list, never SVG. */
export const BOT_IMAGE_MEDIA_TYPES = ['image/png', 'image/webp'] as const;
export type BotImageMediaType = (typeof BOT_IMAGE_MEDIA_TYPES)[number];

/** Largest decoded avatar image, in bytes. */
export const BOT_IMAGE_MAX_BYTES = 128 * 1024;
/** An avatar image is exactly square, with sides in this range, in pixels. */
export const BOT_IMAGE_MIN_SIDE = 32;
export const BOT_IMAGE_MAX_SIDE = 256;

/**
 * Portable Bot identity; emoji color still tints its bubbles and marks. An
 * image carries no color: it draws as itself and tints nothing. Its `data`
 * is standard base64 without a `data:` prefix (CAN-9943).
 */
export type BotGlyph =
  | { readonly kind: 'default' }
  | { readonly kind: 'icon'; readonly name: string; readonly color: BotColor }
  | {
      readonly kind: 'emoji';
      readonly emoji: string;
      readonly color: BotColor;
    }
  | {
      readonly kind: 'image';
      readonly mediaType: BotImageMediaType;
      readonly data: string;
    };

export type BotImageGlyph = Extract<BotGlyph, { kind: 'image' }>;

/** The identity color of a glyph; the default mark and images have none. */
export function botGlyphColor(glyph: BotGlyph): BotColor | null {
  return glyph.kind === 'icon' || glyph.kind === 'emoji' ? glyph.color : null;
}

const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_ENCODED_LENGTH = Math.ceil(BOT_IMAGE_MAX_BYTES / 3) * 4;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function decodeBase64(data: string): Uint8Array | null {
  if (data.length === 0 || data.length > MAX_ENCODED_LENGTH) return null;
  if (!BASE64.test(data)) return null;
  let binary: string;
  try {
    binary = atob(data);
  } catch {
    return null;
  }
  if (binary.length > BOT_IMAGE_MAX_BYTES) return null;
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** A byte the caller has already length-checked; 0 past the end. */
function at(bytes: Uint8Array, index: number): number {
  return bytes[index] ?? 0;
}

function ascii(bytes: Uint8Array, start: number, text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[start + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function uint32BE(bytes: Uint8Array, start: number): number {
  return (
    at(bytes, start) * 0x1000000 +
    ((at(bytes, start + 1) << 16) |
      (at(bytes, start + 2) << 8) |
      at(bytes, start + 3))
  );
}

function uint24LE(bytes: Uint8Array, start: number): number {
  return (
    at(bytes, start) |
    (at(bytes, start + 1) << 8) |
    (at(bytes, start + 2) << 16)
  );
}

/** An image's pixel size as its header declares it. */
export interface ImageHeaderSize {
  readonly width: number;
  readonly height: number;
}

/**
 * PNG: signature, then an IHDR chunk of length 13 with width and height.
 * Also the upload picker's pre-decode size check (CAN-9945).
 */
export function readPngSize(bytes: Uint8Array): ImageHeaderSize | null {
  if (bytes.length < 33) return null;
  if (!PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return null;
  if (uint32BE(bytes, 8) !== 13 || !ascii(bytes, 12, 'IHDR')) return null;
  return { width: uint32BE(bytes, 16), height: uint32BE(bytes, 20) };
}

/** WebP: a RIFF/WEBP container whose first chunk is VP8, VP8L or VP8X. */
export function readWebpSize(bytes: Uint8Array): ImageHeaderSize | null {
  if (bytes.length < 30) return null;
  if (!ascii(bytes, 0, 'RIFF') || !ascii(bytes, 8, 'WEBP')) return null;
  if (ascii(bytes, 12, 'VP8 ')) {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return null;
    }
    return {
      width: (at(bytes, 26) | (at(bytes, 27) << 8)) & 0x3fff,
      height: (at(bytes, 28) | (at(bytes, 29) << 8)) & 0x3fff,
    };
  }
  if (ascii(bytes, 12, 'VP8L')) {
    if (bytes[20] !== 0x2f) return null;
    const bits =
      at(bytes, 21) |
      (at(bytes, 22) << 8) |
      (at(bytes, 23) << 16) |
      (at(bytes, 24) << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (ascii(bytes, 12, 'VP8X')) {
    return { width: uint24LE(bytes, 24) + 1, height: uint24LE(bytes, 27) + 1 };
  }
  return null;
}

/**
 * The one check for an image glyph's bytes (CAN-9943): an allowed media
 * type; canonical base64 within the size cap; magic bytes that match the
 * declared type; and a square header size within the allowed sides. It
 * reads the header only: it does not prove the whole image decodes.
 */
export function isValidBotImageGlyph(glyph: {
  readonly mediaType: unknown;
  readonly data: unknown;
}): boolean {
  if (typeof glyph.data !== 'string') return false;
  const readSize =
    glyph.mediaType === 'image/png'
      ? readPngSize
      : glyph.mediaType === 'image/webp'
        ? readWebpSize
        : null;
  if (!readSize) return false;
  const bytes = decodeBase64(glyph.data);
  const size = bytes ? readSize(bytes) : null;
  return (
    size !== null &&
    size.width === size.height &&
    size.width >= BOT_IMAGE_MIN_SIDE &&
    size.width <= BOT_IMAGE_MAX_SIDE
  );
}

/** The `src` of an image glyph, built only from its validated fields. */
export function botImageSource(glyph: BotImageGlyph): string {
  return `data:${glyph.mediaType};base64,${glyph.data}`;
}

const NEEDS_PRESENTATION = /^(?=\p{Emoji})\P{Emoji_Presentation}$/u;
const VS16 = String.fromCodePoint(0xfe0f);
let rgiEmoji: RegExp | null | undefined;

/**
 * Anchored, so it matches exactly one RGI emoji sequence (one grapheme).
 * Built on first use, not at import: an engine without the `v` flag then
 * refuses every emoji instead of failing to load this module.
 */
function rgiEmojiPattern(): RegExp | null {
  if (rgiEmoji === undefined) {
    try {
      rgiEmoji = new RegExp('^\\p{RGI_Emoji}$', 'v');
    } catch {
      rgiEmoji = null;
    }
  }
  return rgiEmoji;
}

/**
 * The one rule for an emoji avatar: `text`, trimmed, must be exactly one RGI
 * emoji grapheme (skin tones, flags, keycaps and ZWJ sequences included).
 * A text-presentation base such as `❤` gets U+FE0F when that makes an RGI
 * emoji (a partly qualified sequence with a skin tone is refused). Returns the normalized emoji, or null. Uses this engine's Unicode
 * tables, so an emoji newer than the engine is refused.
 */
export function normalizeSingleEmoji(text: string): string | null {
  const pattern = rgiEmojiPattern();
  const trimmed = text.trim();
  if (pattern === null || trimmed.length === 0 || trimmed.length > 32)
    return null;
  if (pattern.test(trimmed)) return trimmed;
  const points = [...trimmed];
  const qualified = points
    .map((point, index) =>
      NEEDS_PRESENTATION.test(point) && points[index + 1] !== VS16
        ? point + VS16
        : point,
    )
    .join('');
  return qualified.length <= 32 && pattern.test(qualified) ? qualified : null;
}

/** A glyph a person or an agent may newly write: an emoji is normalized. */
export function isWritableBotGlyph(glyph: BotGlyph): boolean {
  return (
    glyph.kind !== 'emoji' || normalizeSingleEmoji(glyph.emoji) === glyph.emoji
  );
}
