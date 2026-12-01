// Image file signatures (CAN-7960). Without Vision moderation, or off GCS,
// nothing else stops arbitrary bytes reaching a public URL, so an avatar or
// logo is published only when its magic bytes match the type its key declares.

import type { AllowedAvatarMimeType } from '@/lib/account-api-contracts';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const GIF87A_SIGNATURE = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61];
const GIF89A_SIGNATURE = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return (
    bytes.byteLength >= signature.length &&
    signature.every((byte, index) => bytes[index] === byte)
  );
}

/** The image type the bytes' signature names, or null for anything else. */
export function detectImageMimeType(
  bytes: Uint8Array,
): AllowedAvatarMimeType | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return 'image/png';
  if (startsWith(bytes, JPEG_SIGNATURE)) return 'image/jpeg';
  if (
    startsWith(bytes, GIF87A_SIGNATURE) ||
    startsWith(bytes, GIF89A_SIGNATURE)
  ) {
    return 'image/gif';
  }
  return null;
}

const EXTENSION_MIME_TYPES: Readonly<Record<string, AllowedAvatarMimeType>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
};

/** The image type an avatar or logo key's extension declares, or null. */
export function imageMimeTypeForKey(key: string): AllowedAvatarMimeType | null {
  const leaf = key.slice(key.lastIndexOf('/') + 1);
  const dot = leaf.lastIndexOf('.');
  if (dot <= 0) return null;
  const extension = leaf.slice(dot + 1);
  return Object.hasOwn(EXTENSION_MIME_TYPES, extension)
    ? EXTENSION_MIME_TYPES[extension]
    : null;
}
