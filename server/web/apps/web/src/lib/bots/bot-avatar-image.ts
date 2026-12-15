/**
 * A Bot's image avatar in its owner's cloud account, for the line that names
 * whose agent wrote a Slack post (`lib/slack/attribution.ts`). The desktop
 * keeps a Bot's avatar as a PNG or WebP glyph; only a signed-in person's
 * desktop sends it here, and only for a Bot whose turn posts to Slack.
 *
 * Slack shows only PNG, JPEG or GIF pictures, so the image is decoded and
 * written again as a PNG of at most 128 pixels a side (Slack draws it far
 * smaller), which also drops anything but the pixels. The PNG then takes the
 * profile picture path: into the private store, through the same safety
 * check (`moderateAndPublish`), and into the public store under the person's
 * own profile pictures. Its key is the PNG's content hash, so a repeat
 * upload of a stored picture answers with its URL and checks nothing again.
 */
import 'server-only';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import {
  BOT_AVATAR_IMAGE_REFUSED,
  type BotAvatarImageUploadResponse,
} from '@canopy/protocol/bots';
import { isValidBotImageGlyph } from '@canopy/protocol/bot-glyph';
import { getObjectStore } from '@/lib/object-storage';
import { isNotFound } from '@/lib/object-storage/errors';
import { botAvatarObjectKey } from '@/lib/uploads/gcs-config';
import { moderateAndPublish } from '@/lib/uploads/gcs-storage';

/** The largest upload body: a 128 KiB image as base64, and its JSON. */
export const MAX_BOT_AVATAR_REQUEST_BYTES = 200 * 1024;
/** The stored picture's largest side, in pixels. */
const STORED_SIDE_MAX = 128;

export type BotAvatarImageResult =
  | { readonly ok: true; readonly body: BotAvatarImageUploadResponse }
  | {
      readonly ok: false;
      readonly status: 400 | 422;
      readonly error: string;
      readonly code?: string;
    };

const INVALID: BotAvatarImageResult = {
  ok: false,
  status: 400,
  error: 'Send a Bot image avatar: a square PNG or WebP image.',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The glyph's pixels as a PNG, or null when they don't decode. */
async function storedPng(image: Buffer): Promise<Buffer | null> {
  try {
    return await sharp(image, { limitInputPixels: 256 * 256 })
      .resize(STORED_SIDE_MAX, STORED_SIDE_MAX, {
        fit: 'cover',
        withoutEnlargement: true,
      })
      .png({ compressionLevel: 9 })
      .toBuffer();
  } catch {
    return null;
  }
}

async function publicObjectExists(key: string): Promise<boolean> {
  try {
    await (await getObjectStore('public')).head(key);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

async function storedAt(key: string): Promise<BotAvatarImageResult> {
  return {
    ok: true,
    body: { url: (await getObjectStore('public')).publicUrl(key) },
  };
}

/**
 * Stores a Bot's image avatar for the person `userExternalId` and answers
 * with its public URL; 400 for a body that isn't exactly a valid image glyph,
 * 422 for a picture the safety check refused.
 */
export async function storeBotAvatarImage(
  userExternalId: string,
  bodyText: string,
): Promise<BotAvatarImageResult> {
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return INVALID;
  }
  if (
    !isRecord(body) ||
    Object.keys(body).length !== 2 ||
    !isValidBotImageGlyph({ mediaType: body.mediaType, data: body.data }) ||
    typeof body.data !== 'string'
  ) {
    return INVALID;
  }
  const png = await storedPng(Buffer.from(body.data, 'base64'));
  if (png === null) return INVALID;

  const key = botAvatarObjectKey(
    userExternalId,
    createHash('sha256').update(png).digest('hex'),
  );
  if (await publicObjectExists(key)) return storedAt(key);
  await (
    await getObjectStore('private')
  ).put(key, png, { contentType: 'image/png' });
  const moderation = await moderateAndPublish(key);
  if (!moderation.isSafe) {
    // A concurrent upload of the same picture shares this key, and its safety
    // check removes the private copy this one may still be reading. The
    // public object then shows that the picture passed.
    if (await publicObjectExists(key)) return storedAt(key);
    return {
      ok: false,
      status: 422,
      error: "This picture can't be used.",
      code: BOT_AVATAR_IMAGE_REFUSED,
    };
  }
  return { ok: true, body: { url: moderation.url } };
}
