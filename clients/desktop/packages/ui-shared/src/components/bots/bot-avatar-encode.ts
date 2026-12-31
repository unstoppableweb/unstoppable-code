import {
  isValidBotImageGlyph,
  type BotImageGlyph,
  type BotImageMediaType,
} from '@canopy/protocol/bot-glyph';

/*
 * The one encoder from pixels to a CAN-9943 image glyph, shared by the
 * picker tabs that make an image (Upload, CAN-9945; Generate, CAN-9946).
 * Browser-only.
 */

/** Encodes the image at `side` px; `null` when the encoder can't. */
export type AvatarEncode = (
  side: number,
  type: BotImageMediaType,
  quality: number,
) => Promise<Blob | null>;

interface EncodeAttempt {
  readonly side: number;
  readonly type: BotImageMediaType;
  readonly quality: number;
}

/**
 * Each group is tried in turn; within a group the smallest accepted result
 * wins. Lossless WebP (quality 1) keeps flat icons crisp and small; lossy
 * WebP keeps photos small. PNG is last, for an encoder without WebP.
 */
const ENCODE_LADDER: readonly (readonly EncodeAttempt[])[] = [
  [
    { side: 256, type: 'image/webp', quality: 1 },
    { side: 256, type: 'image/webp', quality: 0.85 },
  ],
  [{ side: 256, type: 'image/webp', quality: 0.6 }],
  [{ side: 192, type: 'image/webp', quality: 0.85 }],
  [{ side: 128, type: 'image/webp', quality: 0.85 }],
  [{ side: 256, type: 'image/png', quality: 1 }],
  [{ side: 192, type: 'image/png', quality: 1 }],
  [{ side: 128, type: 'image/png', quality: 1 }],
];

function base64Of(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

/**
 * The avatar glyph for an encoder, or `null` when no attempt yields one the
 * glyph rule accepts. A blob of another type than asked (an encoder without
 * WebP returns PNG) does not count for that attempt.
 */
export async function pickAvatarEncoding(
  encode: AvatarEncode,
): Promise<BotImageGlyph | null> {
  for (const group of ENCODE_LADDER) {
    let best: BotImageGlyph | null = null;
    for (const attempt of group) {
      const blob = await encode(attempt.side, attempt.type, attempt.quality);
      if (blob === null || blob.type !== attempt.type) continue;
      const glyph: BotImageGlyph = {
        kind: 'image',
        mediaType: attempt.type,
        data: base64Of(new Uint8Array(await blob.arrayBuffer())),
      };
      if (!isValidBotImageGlyph(glyph)) continue;
      if (best === null || glyph.data.length < best.data.length) best = glyph;
    }
    if (best !== null) return best;
  }
  return null;
}

/**
 * Draws with `draw` on a fresh `side`-px square canvas and encodes it;
 * `null` when the browser has no 2D context or the encoder gives no blob.
 * A throw from `draw` or `toBlob` (a tainted canvas) rejects: callers map it
 * to their own failure.
 */
export async function encodeAvatarCanvas(
  side: number,
  type: BotImageMediaType,
  quality: number,
  draw: (context: CanvasRenderingContext2D) => void,
): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = side;
  canvas.height = side;
  const context = canvas.getContext('2d');
  if (context === null) return null;
  draw(context);
  return await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, type, quality),
  );
}
