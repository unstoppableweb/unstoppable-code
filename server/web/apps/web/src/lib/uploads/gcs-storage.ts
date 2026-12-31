import { randomUUID } from 'node:crypto';
import {
  type AllowedAvatarMimeType,
  MAX_AVATAR_UPLOAD_BYTES,
} from '@/lib/account-api-contracts';
import { activeStorageBackend, getObjectStore } from '@/lib/object-storage';
import { isNotFound } from '@/lib/object-storage/errors';
import type { ObjectStore } from '@/lib/object-storage/port';
import { getImageModerator } from '@/lib/moderation/image-moderator';
import {
  detectImageMimeType,
  imageMimeTypeForKey,
} from '@/lib/moderation/image-signature';
import { resolveImageModeration } from '@/lib/config/storage-settings';
import {
  AVATAR_OBJECT_PREFIX,
  FEEDBACK_OBJECT_PREFIX,
  MAX_FEEDBACK_UPLOAD_BYTES,
  ORG_LOGO_OBJECT_PREFIX,
  ORG_MEMBER_AVATAR_OBJECT_PREFIX,
} from '@/lib/uploads/gcs-config';

const SIGNED_URL_TTL_MS = 15 * 60 * 1000;

const MIME_EXTENSIONS: Record<AllowedAvatarMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
};

export interface SignedUploadUrl {
  filePath: string;
  uploadUrl: string;
}

async function createSignedObjectUploadUrl(input: {
  objectPrefix: string;
  ownerExternalId: string;
  mimeType: AllowedAvatarMimeType;
  size: number;
}): Promise<SignedUploadUrl> {
  if (input.size > MAX_AVATAR_UPLOAD_BYTES) {
    throw new Error('Image upload exceeds the maximum allowed size.');
  }

  const extension = MIME_EXTENSIONS[input.mimeType];
  const filePath = `${input.objectPrefix}/${input.ownerExternalId}/${randomUUID()}.${extension}`;

  const target = await (
    await getObjectStore('private')
  ).createUploadTarget(filePath, {
    contentLength: input.size,
    contentType: input.mimeType,
    expiresAt: new Date(Date.now() + SIGNED_URL_TTL_MS),
  });

  return { filePath, uploadUrl: target.url };
}

export async function createSignedUploadUrl(input: {
  userExternalId: string;
  mimeType: AllowedAvatarMimeType;
  size: number;
}): Promise<SignedUploadUrl> {
  return createSignedObjectUploadUrl({
    objectPrefix: AVATAR_OBJECT_PREFIX,
    ownerExternalId: input.userExternalId,
    mimeType: input.mimeType,
    size: input.size,
  });
}

export async function createSignedOrgLogoUploadUrl(input: {
  orgExternalId: string;
  mimeType: AllowedAvatarMimeType;
  size: number;
}): Promise<SignedUploadUrl> {
  return createSignedObjectUploadUrl({
    objectPrefix: ORG_LOGO_OBJECT_PREFIX,
    ownerExternalId: input.orgExternalId,
    mimeType: input.mimeType,
    size: input.size,
  });
}

export async function createSignedFeedbackUploadUrl(input: {
  ownerExternalId: string;
  reportId: string;
  size: number;
}): Promise<SignedUploadUrl> {
  if (input.size > MAX_FEEDBACK_UPLOAD_BYTES) {
    throw new Error('Diagnostics upload exceeds the maximum allowed size.');
  }
  if (
    input.reportId.length === 0 ||
    input.reportId.includes('/') ||
    input.reportId.includes('..')
  ) {
    throw new Error('Invalid feedback report id.');
  }

  const filePath = `${FEEDBACK_OBJECT_PREFIX}/${input.ownerExternalId}/${input.reportId}/${randomUUID()}.zip`;

  const target = await (
    await getObjectStore('private')
  ).createUploadTarget(filePath, {
    contentLength: input.size,
    contentType: 'application/zip',
    expiresAt: new Date(Date.now() + SIGNED_URL_TTL_MS),
  });

  return { filePath, uploadUrl: target.url };
}

export async function downloadFeedbackObject(
  filePath: string,
): Promise<Buffer> {
  return (await getObjectStore('private')).get(filePath);
}

export async function createSignedOrgMemberAvatarUploadUrl(input: {
  orgExternalId: string;
  userExternalId: string;
  mimeType: AllowedAvatarMimeType;
  size: number;
}): Promise<SignedUploadUrl> {
  return createSignedObjectUploadUrl({
    objectPrefix: ORG_MEMBER_AVATAR_OBJECT_PREFIX,
    ownerExternalId: `${input.orgExternalId}/${input.userExternalId}`,
    mimeType: input.mimeType,
    size: input.size,
  });
}

export type ModerationResult =
  | { isSafe: true; url: string }
  | { isSafe: false };

export function publicUrlFor(bucket: string, filePath: string): string {
  return `https://storage.googleapis.com/${bucket}/${filePath}`;
}

async function readValidatedImage(
  quarantine: ObjectStore,
  filePath: string,
): Promise<Buffer | null> {
  const declared = imageMimeTypeForKey(filePath);
  if (declared === null) return null;
  let bytes: Buffer;
  try {
    const head = await quarantine.head(filePath);
    if (!(head.sizeBytes <= MAX_AVATAR_UPLOAD_BYTES)) return null;
    bytes = await quarantine.get(filePath);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  if (bytes.byteLength > MAX_AVATAR_UPLOAD_BYTES) return null;
  return detectImageMimeType(bytes) === declared ? bytes : null;
}

export async function moderateAndPublish(
  filePath: string,
): Promise<ModerationResult> {
  const quarantine = await getObjectStore('private');
  const moderator = await getImageModerator();
  const validate =
    resolveImageModeration() === 'off' || activeStorageBackend() !== 'gcs';

  let bytes: Buffer | null = null;
  if (validate) {
    bytes = await readValidatedImage(quarantine, filePath);
    if (bytes === null) {
      await quarantine.delete(filePath);
      return { isSafe: false };
    }
  }
  const validatedBytes = bytes;

  const verdict = await moderator.moderate({
    mimeType: imageMimeTypeForKey(filePath) ?? 'application/octet-stream',
    ...(quarantine.nativeUri === undefined
      ? {}
      : { nativeUri: quarantine.nativeUri(filePath) }),
    read: async () => {
      if (validatedBytes !== null) return validatedBytes;
      const read = await readValidatedImage(quarantine, filePath);
      if (read === null) throw new Error('Image upload is not readable.');
      return read;
    },
  });

  if (verdict === 'unsafe') {
    await quarantine.delete(filePath);
    return { isSafe: false };
  }

  const publicStore = await getObjectStore('public');
  const declared = imageMimeTypeForKey(filePath);
  try {
    if (validatedBytes !== null && declared !== null) {
      await publicStore.put(filePath, validatedBytes, {
        contentType: declared,
      });
    } else {
      await quarantine.copyTo(filePath, {
        toStore: 'public',
        toKey: filePath,
      });
    }
  } finally {
    await quarantine.delete(filePath);
  }

  return { isSafe: true, url: publicStore.publicUrl(filePath) };
}
