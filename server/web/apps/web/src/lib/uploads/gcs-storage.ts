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

/**
 * Storage service for profile avatars, org logos and feedback diagnostics.
 *
 * Mirrors the two-stage signed-URL flow from `unstoppable-domains-website`:
 *   1. {@link createSignedUploadUrl} issues an upload URL into the private
 *      quarantine store; the client PUTs the bytes to it.
 *   2. {@link moderateAndPublish} moderates the quarantined object, then
 *      copies safe images into the public store.
 *
 * Since CAN-7960 both stages go through the object storage port and the
 * moderation port. On hosted GCS with Vision the calls are the ones this
 * module made before: v4 signed URLs straight to GCS, SafeSearch on the
 * `gs://` URI and a bucket-to-bucket copy. On the `local` and `s3` backends
 * the upload URL is the server's own transfer route, and the public URL its
 * public object route (docs/web-object-storage.md).
 */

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

/**
 * Issue a v4 signed write URL into the quarantine bucket for a single image
 * upload, scoped to `{objectPrefix}/{ownerExternalId}/...` so ownership is
 * derivable from the object path during commit. Shared by the avatar and org
 * logo flows.
 */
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

  // The target binds the exact byte length the client declared (validated
  // against the cap above), so a PUT whose body differs is rejected.
  // Content-Length is a CORS-safelisted header the browser sets from the file
  // body, so GCS needs no custom bucket CORS entry — matching
  // unstoppable-domains-website.
  const target = await (
    await getObjectStore('private')
  ).createUploadTarget(filePath, {
    contentLength: input.size,
    contentType: input.mimeType,
    expiresAt: new Date(Date.now() + SIGNED_URL_TTL_MS),
  });

  return { filePath, uploadUrl: target.url };
}

/**
 * Issue a v4 signed write URL into the quarantine bucket for a single avatar
 * upload. The object path is scoped to the user so ownership is derivable from
 * the path during commit.
 */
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

/**
 * Issue a v4 signed write URL into the quarantine bucket for a single org logo
 * upload. The object path is scoped to the org so ownership is derivable from
 * the path during commit.
 */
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

/**
 * Issue a v4 signed write URL into the quarantine bucket for a single feedback
 * diagnostics zip. The object path is scoped to the reporter so ownership is
 * derivable from the path during the attachment-commit step. Unlike the avatar
 * flow there is NO Vision moderation and NO public-bucket copy: diagnostics
 * contain logs/transcripts and stay in the private quarantine bucket only.
 */
export async function createSignedFeedbackUploadUrl(input: {
  ownerExternalId: string;
  reportId: string;
  size: number;
}): Promise<SignedUploadUrl> {
  if (input.size > MAX_FEEDBACK_UPLOAD_BYTES) {
    throw new Error('Diagnostics upload exceeds the maximum allowed size.');
  }
  // The report id is embedded as a path segment so the attachment-commit step
  // can verify the object was minted for this exact issue (see
  // `isOwnFeedbackPath`). Reject anything that is not a single safe segment so
  // a malformed id cannot alter the object key.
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

/**
 * Download the bytes of a quarantined feedback diagnostics object so they can be
 * forwarded to Linear as a durable attachment. Callers must verify ownership of
 * `filePath` before invoking this.
 */
export async function downloadFeedbackObject(
  filePath: string,
): Promise<Buffer> {
  return (await getObjectStore('private')).get(filePath);
}

/**
 * Issue a v4 signed write URL into the quarantine bucket for a single org-member
 * avatar override upload. The object path is scoped to the composite
 * `{orgExternalId}/{userExternalId}` owner so ownership (org + member) is
 * derivable from the path during commit.
 */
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

/**
 * Build the public HTTPS URL for an object in a public GCS bucket. Kept
 * GCS-shaped for hosted callers; the active backend's URL comes from the
 * `public` store's `publicUrl`.
 */
export function publicUrlFor(bucket: string, filePath: string): string {
  return `https://storage.googleapis.com/${bucket}/${filePath}`;
}

/**
 * The uploaded image's bytes when it exists, is at most
 * `MAX_AVATAR_UPLOAD_BYTES`, and its magic bytes are PNG, JPEG or GIF and
 * match the type its key's extension declares; otherwise null.
 */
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
  // The upload URL stays usable until it expires, so the object can be
  // replaced between the size check and the read: check the bytes too.
  if (bytes.byteLength > MAX_AVATAR_UPLOAD_BYTES) return null;
  return detectImageMimeType(bytes) === declared ? bytes : null;
}

/**
 * Moderate the quarantined image; on a safe verdict copy it into the public
 * store and delete the quarantine copy, returning the public URL. On an unsafe
 * verdict, delete the quarantine copy and report failure.
 *
 * Whenever moderation is `off` or the backend is not GCS, the upload is first
 * validated server-side ({@link readValidatedImage}); a failure is reported as
 * unsafe. Hosted GCS with Vision skips it, so it makes no new read.
 *
 * Fails closed: if SafeSearch returns no usable verdict the image is treated
 * as unsafe and not published, so an unmoderated object can never reach the
 * public store.
 */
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
  // Always remove the quarantine copy, even if the publish throws, so a
  // scanned-safe object cannot accumulate in the quarantine store.
  try {
    if (validatedBytes !== null && declared !== null) {
      // Publish the bytes that were validated and moderated. The upload URL
      // stays usable until it expires, so a copy could pick up a replacement
      // uploaded while moderation ran.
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
