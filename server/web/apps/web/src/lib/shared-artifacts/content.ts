import {
  MAX_SHARED_ARTIFACT_POSTER_DIMENSION,
  SHARED_ARTIFACT_SITE_MEDIA_TYPE,
  parseSharedArtifactSiteBundle,
  type SharedArtifactMediaType,
} from '@canopy/protocol/shared-artifacts';

/**
 * Upload content checks (CAN-8016). Text kinds must be valid UTF-8; binary
 * images and PDF must start with their format's magic bytes. A site bundle
 * (CAN-8079) must be valid UTF-8 and pass the contract's own bundle parser,
 * the same check desktop runs before uploading. HTML, SVG and site pages are
 * not sanitized: safety comes from the content route's inert response and the
 * viewer's sandbox. A poster (CAN-8231) must be a PNG or WebP of bounded size.
 */

const MAGIC: Readonly<Record<string, readonly (readonly number[])[]>> = {
  'image/png': [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  'image/jpeg': [[0xff, 0xd8, 0xff]],
  'image/gif': [
    [0x47, 0x49, 0x46, 0x38, 0x37, 0x61],
    [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
  ],
  'application/pdf': [[0x25, 0x50, 0x44, 0x46, 0x2d]],
};

const TEXT_TYPES: ReadonlySet<string> = new Set([
  'text/html',
  'text/markdown',
  'image/svg+xml',
]);

function startsWith(bytes: Buffer, prefix: readonly number[]): boolean {
  return (
    bytes.byteLength >= prefix.length &&
    prefix.every((value, index) => bytes[index] === value)
  );
}

function isWebp(bytes: Buffer): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP'
  );
}

function decodeUtf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function isUtf8(bytes: Buffer): boolean {
  return decodeUtf8(bytes) !== null;
}

/** The page count of a bundle the contract parser accepts, or null. */
function siteBundlePageCount(bytes: Buffer): number | null {
  const text = decodeUtf8(bytes);
  if (text === null) return null;
  const parsed = parseSharedArtifactSiteBundle(text);
  return parsed.ok ? parsed.bundle.pages.length : null;
}

/** What the upload route learns from accepted content. */
export type SharedArtifactContentCheck =
  | { readonly valid: false }
  | { readonly valid: true; readonly sitePageCount?: number };

/**
 * Whether `bytes` are acceptable content for the staged media type, with a
 * site bundle's page count (CAN-8231), counted from the one parse the check
 * already makes.
 */
export function checkSharedArtifactContent(
  mediaType: SharedArtifactMediaType | string,
  bytes: Buffer,
): SharedArtifactContentCheck {
  if (mediaType === SHARED_ARTIFACT_SITE_MEDIA_TYPE) {
    const pageCount = siteBundlePageCount(bytes);
    return pageCount === null
      ? { valid: false }
      : { valid: true, sitePageCount: pageCount };
  }
  if (TEXT_TYPES.has(mediaType)) return { valid: isUtf8(bytes) };
  if (mediaType === 'image/webp') return { valid: isWebp(bytes) };
  const prefixes = MAGIC[mediaType];
  return {
    valid:
      prefixes !== undefined &&
      prefixes.some((prefix) => startsWith(bytes, prefix)),
  };
}

/** A PNG's IHDR size, or null when the header is not a PNG's. */
function pngSize(bytes: Buffer): { width: number; height: number } | null {
  const signature = MAGIC['image/png']?.[0];
  if (
    signature === undefined ||
    bytes.byteLength < 24 ||
    !startsWith(bytes, signature) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('latin1', 12, 16) !== 'IHDR'
  )
    return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** A WebP's canvas size from its first chunk (VP8, VP8L or VP8X), or null. */
function webpSize(bytes: Buffer): { width: number; height: number } | null {
  if (!isWebp(bytes) || bytes.byteLength < 30) return null;
  switch (bytes.toString('latin1', 12, 16)) {
    case 'VP8X':
      return {
        width: bytes.readUIntLE(24, 3) + 1,
        height: bytes.readUIntLE(27, 3) + 1,
      };
    case 'VP8L': {
      if (bytes[20] !== 0x2f) return null;
      const bits = bytes.readUInt32LE(21);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      };
    }
    case 'VP8 ':
      if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a)
        return null;
      return {
        width: bytes.readUInt16LE(26) & 0x3fff,
        height: bytes.readUInt16LE(28) & 0x3fff,
      };
    default:
      return null;
  }
}

/**
 * Whether `bytes` are an acceptable poster (CAN-8231): the declared PNG or
 * WebP, with each side between 1 and the dimension bound, read from the
 * header alone. The bound keeps a tile from decoding a huge image; the bytes
 * are otherwise served as stored, inert.
 */
export function isSharedArtifactPosterValid(
  mediaType: string,
  bytes: Buffer,
): boolean {
  const size =
    mediaType === 'image/png'
      ? pngSize(bytes)
      : mediaType === 'image/webp'
        ? webpSize(bytes)
        : null;
  return (
    size !== null &&
    size.width >= 1 &&
    size.height >= 1 &&
    size.width <= MAX_SHARED_ARTIFACT_POSTER_DIMENSION &&
    size.height <= MAX_SHARED_ARTIFACT_POSTER_DIMENSION
  );
}
