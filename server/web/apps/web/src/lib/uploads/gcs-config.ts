import { MAX_AVATAR_UPLOAD_BYTES } from '@/lib/account-api-contracts';
import { MAX_FEEDBACK_ARCHIVE_BYTES } from '@canopy/protocol/feedback-report';
import { imageMimeTypeForKey } from '@/lib/moderation/image-signature';
import { isCanonicalUuid } from '@/lib/uuid';

/**
 * Object-key prefix for Canopy avatar uploads. Each user's avatars live under
 * `canopy/avatars/user/{userExternalId}/...` so ownership of an object can be
 * derived from its path alone (see {@link isOwnAvatarPath}).
 */
export const AVATAR_OBJECT_PREFIX = 'canopy/avatars/user';

/**
 * Object-key prefix for Canopy organization logo uploads. Each org's logos live
 * under `canopy/logos/organization/{orgExternalId}/...` so ownership of an
 * object can be derived from its path alone (see {@link isOwnOrgLogoPath}).
 */
export const ORG_LOGO_OBJECT_PREFIX = 'canopy/logos/organization';

/**
 * Object-key prefix for Canopy feedback diagnostics uploads. Each reporter's
 * diagnostics zips live under `canopy/feedback/{ownerExternalId}/...` so
 * ownership of an object can be derived from its path alone (see
 * {@link isOwnFeedbackPath}). These objects contain logs/transcripts and must
 * stay in the private quarantine bucket only — they are never copied to the
 * public assets bucket.
 */
export const FEEDBACK_OBJECT_PREFIX = 'canopy/feedback';

/**
 * Maximum diagnostics zip size accepted for a feedback upload (~25 MB). Distinct
 * from the avatar cap because diagnostics bundles are larger.
 */
export const MAX_FEEDBACK_UPLOAD_BYTES = MAX_FEEDBACK_ARCHIVE_BYTES;

/**
 * Object-key prefix for org-scoped member avatar overrides. Each object lives
 * under `canopy/avatars/organization-member/{orgExternalId}/{userExternalId}/...`
 * so ownership can be derived from the path alone (see
 * {@link isOrgMemberAvatarPath}). The composite `{org}/{user}` owner segment
 * keeps the override scoped to a single member of a single org.
 */
export const ORG_MEMBER_AVATAR_OBJECT_PREFIX =
  'canopy/avatars/organization-member';

export interface GcsBucketConfig {
  /** Bucket uploads land in first, before moderation. */
  quarantineBucket: string;
  /** Public bucket moderated images are copied into. */
  publicBucket: string;
}

/**
 * Resolve the quarantine + public bucket ids from env. There is no code
 * default (CAN-7958): `pnpm run prepare:dev` writes the staging buckets for
 * local development, and Helm sets each environment's.
 *
 * In production the env vars are required: silently falling back to the staging
 * buckets there would write user avatars into the wrong project, so a missing
 * value fails fast instead of defaulting.
 */
export function getGcsBucketConfig(): GcsBucketConfig {
  const quarantineBucket = process.env.GCS_USER_IMAGES_QUARANTINE_BUCKET;
  const publicBucket = process.env.GCS_PUBLIC_ASSETS_BUCKET;

  if (process.env.NODE_ENV === 'production') {
    if (!quarantineBucket || !publicBucket) {
      throw new Error(
        'GCS_USER_IMAGES_QUARANTINE_BUCKET and GCS_PUBLIC_ASSETS_BUCKET must be set in production.',
      );
    }
    return { quarantineBucket, publicBucket };
  }

  if (!quarantineBucket || !publicBucket) {
    throw new Error(
      'GCS_USER_IMAGES_QUARANTINE_BUCKET and GCS_PUBLIC_ASSETS_BUCKET are not set. Run `pnpm run prepare:dev`.',
    );
  }
  return { quarantineBucket, publicBucket };
}

/** Maximum upload size enforced when issuing a signed write URL. */
export const MAX_UPLOAD_FILE_SIZE = MAX_AVATAR_UPLOAD_BYTES;

/**
 * Returns true only when `filePath` is a well-formed avatar object owned by the
 * given user. Guards the commit route so a caller cannot publish another user's
 * (or an arbitrary) quarantined object by supplying its path.
 */
export function isOwnObjectPath(
  filePath: string,
  objectPrefix: string,
  ownerExternalId: string,
): boolean {
  if (filePath.includes('..') || filePath.includes('//')) {
    return false;
  }

  // Require a non-empty object segment after the owner prefix so a bare
  // `${prefix}/${ownerExternalId}/` (a directory, not a file) is rejected.
  const base = `${objectPrefix}/${ownerExternalId}/`;
  return filePath.startsWith(base) && filePath.length > base.length;
}

export function isOwnAvatarPath(
  filePath: string,
  userExternalId: string,
): boolean {
  return isOwnObjectPath(filePath, AVATAR_OBJECT_PREFIX, userExternalId);
}

/**
 * A Bot's picture in its owner's profile pictures:
 * `canopy/avatars/user/{userExternalId}/bots/{sha256 of the PNG}.png`. The
 * content hash names it, so a repeat upload of one picture finds the stored
 * one, and ownership follows from the path as for a profile picture.
 */
export function botAvatarObjectKey(
  userExternalId: string,
  pngSha256: string,
): string {
  return `${AVATAR_OBJECT_PREFIX}/${userExternalId}/bots/${pngSha256}.png`;
}

const BOT_AVATAR_LEAF = /^[0-9a-f]{64}\.png$/;

/** Whether `key` is one of the user's Bot pictures ({@link botAvatarObjectKey}). */
export function isOwnBotAvatarKey(
  key: string,
  userExternalId: string,
): boolean {
  if (userExternalId === '' || userExternalId.includes('/')) return false;
  const base = `${AVATAR_OBJECT_PREFIX}/${userExternalId}/bots/`;
  return key.startsWith(base) && BOT_AVATAR_LEAF.test(key.slice(base.length));
}

/**
 * Returns true only when `filePath` is a well-formed org logo object owned by
 * the given org. Guards the logo commit route so a caller cannot publish
 * another org's (or an arbitrary) quarantined object by supplying its path.
 */
export function isOwnOrgLogoPath(
  filePath: string,
  orgExternalId: string,
): boolean {
  return isOwnObjectPath(filePath, ORG_LOGO_OBJECT_PREFIX, orgExternalId);
}

/**
 * Returns true only when `filePath` is a well-formed feedback diagnostics object
 * owned by the given reporter AND minted for the given report. Guards the
 * attachment-commit route so a caller cannot attach another user's (or an
 * arbitrary) quarantined object, nor attach their own object to a Linear issue
 * they do not own: the object key is `canopy/feedback/{owner}/{reportId}/...`,
 * so requiring both segments to match binds the object to the exact report it
 * was uploaded for.
 */
export function isOwnFeedbackPath(
  filePath: string,
  ownerExternalId: string,
  reportId: string,
): boolean {
  // `reportId` is injected into the prefix below, so it must be a single safe
  // path segment or the match would be meaningless.
  if (
    reportId.length === 0 ||
    reportId.includes('/') ||
    reportId.includes('..')
  ) {
    return false;
  }
  return isOwnObjectPath(
    filePath,
    `${FEEDBACK_OBJECT_PREFIX}/${ownerExternalId}`,
    reportId,
  );
}

/**
 * Returns true only when `filePath` is a well-formed org-member avatar object
 * owned by the given org + member (via the composite `{org}/{user}` owner
 * segment). Guards the org-member avatar commit route so a caller cannot publish
 * an object scoped to a different org or member by supplying its path.
 */
export function isOrgMemberAvatarPath(
  filePath: string,
  orgExternalId: string,
  userExternalId: string,
): boolean {
  return isOwnObjectPath(
    filePath,
    ORG_MEMBER_AVATAR_OBJECT_PREFIX,
    `${orgExternalId}/${userExternalId}`,
  );
}

/** The image extensions the image issuers emit (`png`, `jpg`, `gif`), case-sensitive. */
function isImageLeaf(leaf: string): boolean {
  return imageMimeTypeForKey(leaf) !== null;
}

/** `{lowercase uuid}.{extension}` with exactly one dot. */
function isUuidLeaf(leaf: string): boolean {
  const parts = leaf.split('.');
  return parts.length === 2 && isCanonicalUuid(parts[0] ?? '');
}

/**
 * The upload key shapes the issuers in `gcs-storage.ts` produce, each with
 * opaque single-segment ids and a `randomUUID()` leaf:
 * `{avatar or logo prefix}/{owner}/{uuid}.{png|jpg|gif}`,
 * `{org-member avatar prefix}/{org}/{user}/{uuid}.{png|jpg|gif}` and
 * `{feedback prefix}/{owner}/{reportId}/{uuid}.zip`.
 */
const UPLOAD_KEY_SHAPES: readonly {
  readonly prefix: readonly string[];
  readonly idSegments: number;
  readonly isExtension: (leaf: string) => boolean;
}[] = [
  {
    prefix: AVATAR_OBJECT_PREFIX.split('/'),
    idSegments: 1,
    isExtension: isImageLeaf,
  },
  {
    prefix: ORG_LOGO_OBJECT_PREFIX.split('/'),
    idSegments: 1,
    isExtension: isImageLeaf,
  },
  {
    prefix: ORG_MEMBER_AVATAR_OBJECT_PREFIX.split('/'),
    idSegments: 2,
    isExtension: isImageLeaf,
  },
  {
    prefix: FEEDBACK_OBJECT_PREFIX.split('/'),
    idSegments: 2,
    isExtension: (leaf) => leaf.endsWith('.zip'),
  },
];

/**
 * Whether `key` has a shape an upload issuer in `gcs-storage.ts` can produce.
 * The storage transfer relay serves `private` uploads only for these keys
 * (`object-storage/transfer-key-policy.ts`), so a new upload key shape must be
 * added here too.
 */
export function isUploadObjectKey(key: string): boolean {
  const segments = key.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return false;
  const leaf = segments[segments.length - 1] ?? '';
  if (!isUuidLeaf(leaf)) return false;
  return UPLOAD_KEY_SHAPES.some(
    (shape) =>
      segments.length === shape.prefix.length + shape.idSegments + 1 &&
      shape.prefix.every((segment, index) => segments[index] === segment) &&
      shape.isExtension(leaf),
  );
}
