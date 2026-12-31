import { MAX_AVATAR_UPLOAD_BYTES } from '@/lib/account-api-contracts';
import { MAX_FEEDBACK_ARCHIVE_BYTES } from '@canopy/protocol/feedback-report';
import { imageMimeTypeForKey } from '@/lib/moderation/image-signature';
import { isCanonicalUuid } from '@/lib/uuid';

export const AVATAR_OBJECT_PREFIX = 'canopy/avatars/user';

export const ORG_LOGO_OBJECT_PREFIX = 'canopy/logos/organization';

export const FEEDBACK_OBJECT_PREFIX = 'canopy/feedback';

export const MAX_FEEDBACK_UPLOAD_BYTES = MAX_FEEDBACK_ARCHIVE_BYTES;

export const ORG_MEMBER_AVATAR_OBJECT_PREFIX =
  'canopy/avatars/organization-member';

export interface GcsBucketConfig {
  quarantineBucket: string;
  publicBucket: string;
}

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

export const MAX_UPLOAD_FILE_SIZE = MAX_AVATAR_UPLOAD_BYTES;

export function isOwnObjectPath(
  filePath: string,
  objectPrefix: string,
  ownerExternalId: string,
): boolean {
  if (filePath.includes('..') || filePath.includes('//')) {
    return false;
  }

  const base = `${objectPrefix}/${ownerExternalId}/`;
  return filePath.startsWith(base) && filePath.length > base.length;
}

export function isOwnAvatarPath(
  filePath: string,
  userExternalId: string,
): boolean {
  return isOwnObjectPath(filePath, AVATAR_OBJECT_PREFIX, userExternalId);
}

export function botAvatarObjectKey(
  userExternalId: string,
  pngSha256: string,
): string {
  return `${AVATAR_OBJECT_PREFIX}/${userExternalId}/bots/${pngSha256}.png`;
}

const BOT_AVATAR_LEAF = /^[0-9a-f]{64}\.png$/;

export function isOwnBotAvatarKey(
  key: string,
  userExternalId: string,
): boolean {
  if (userExternalId === '' || userExternalId.includes('/')) return false;
  const base = `${AVATAR_OBJECT_PREFIX}/${userExternalId}/bots/`;
  return key.startsWith(base) && BOT_AVATAR_LEAF.test(key.slice(base.length));
}

export function isOwnOrgLogoPath(
  filePath: string,
  orgExternalId: string,
): boolean {
  return isOwnObjectPath(filePath, ORG_LOGO_OBJECT_PREFIX, orgExternalId);
}

export function isOwnFeedbackPath(
  filePath: string,
  ownerExternalId: string,
  reportId: string,
): boolean {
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

function isImageLeaf(leaf: string): boolean {
  return imageMimeTypeForKey(leaf) !== null;
}

function isUuidLeaf(leaf: string): boolean {
  const parts = leaf.split('.');
  return parts.length === 2 && isCanonicalUuid(parts[0] ?? '');
}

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
