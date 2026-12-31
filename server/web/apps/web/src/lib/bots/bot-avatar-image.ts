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

export const MAX_BOT_AVATAR_REQUEST_BYTES = 200 * 1024;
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
