// ---------------------------------------------------------------------------
// Authenticated public-profile settings service (/account side).
//
// Owns the read/upsert of a user's PublicProfile row plus username-availability
// checks. All validation (username rules, social links, bio length) runs here so
// the route handlers stay thin. Username uniqueness collisions surface as a
// typed `UsernameTakenError` (P2002 via `instanceof`, no casts).
// ---------------------------------------------------------------------------

import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  PUBLIC_PROFILE_BIO_MAX_LENGTH,
  validatePublicUsername,
  validateSocialLinks,
  type SocialLink,
  type UsernameValidationError,
} from '@canopy/protocol/profile';
import type {
  PublicProfileSettings,
  UpdatePublicProfileRequest,
} from '@/lib/account-api-contracts';

/** Thrown when a username claim collides with another profile (P2002). */
export class UsernameTakenError extends Error {
  constructor() {
    super('That username is already taken.');
    this.name = 'UsernameTakenError';
  }
}

/** Thrown when a patch fails validation before it reaches the database. */
export class PublicProfileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicProfileValidationError';
  }
}

/** Availability outcome: available, taken, or a specific validation failure. */
export type UsernameAvailability =
  | 'available'
  | 'taken'
  | UsernameValidationError;

/**
 * Parse a Prisma `Json` links value into a validated typed array. Anything that
 * does not pass {@link validateSocialLinks} degrades to an empty array rather
 * than throwing — persisted rows are always app-validated, so this only guards
 * against a hand-edited or legacy-null column.
 */
function parseStoredLinks(value: Prisma.JsonValue | null): SocialLink[] {
  if (value === null || value === undefined) {
    return [];
  }
  const result = validateSocialLinks(value);
  return result.ok ? result.links : [];
}

function toSettings(row: {
  username: string;
  enabled: boolean;
  bio: string | null;
  links: Prisma.JsonValue | null;
  showCost: boolean;
  showHeatmap: boolean;
}): PublicProfileSettings {
  return {
    username: row.username,
    enabled: row.enabled,
    bio: row.bio,
    links: parseStoredLinks(row.links),
    showCost: row.showCost,
    showHeatmap: row.showHeatmap,
  };
}

/** Current settings for the account card, or null when the user has no row. */
export async function getPublicProfileSettings(
  userId: number,
): Promise<PublicProfileSettings | null> {
  const row = await prisma.publicProfile.findUnique({ where: { userId } });
  return row ? toSettings(row) : null;
}

/**
 * Narrow "does this viewer have a live public profile?" read, keyed by email.
 *
 * Deliberately email-keyed rather than `userId`-keyed: `getFreshSessionUser`
 * (`@/lib/account/auth-gate-service`) is the only thing that maps a session to a
 * numeric user id, it is not `cache()`-wrapped, and it carries a heavy
 * `organizationUsers` / `organizationTeamUsers` include that `PublicPageShell`
 * already pays for on its ACTIVE branch. Email is on the session and is what
 * `getFreshSessionUser` itself looks up by, so this stays a single indexed
 * lookup instead of duplicating that read.
 *
 * Returns `null` when the user has no row at all; callers treat `null` and
 * `{ enabled: false }` the same way.
 */
export async function getPublicProfileStatusForEmail(
  email: string,
): Promise<{ enabled: boolean } | null> {
  const row = await prisma.publicProfile.findFirst({
    where: { user: { email } },
    select: { enabled: true },
  });
  return row ? { enabled: row.enabled } : null;
}

/**
 * Availability check for a claimed username. Validates via the protocol rules
 * first (so the error is specific), then checks for a colliding row owned by a
 * different user. The caller's own current username is always "available".
 */
export async function checkUsernameAvailability(
  rawUsername: string,
  currentUserId: number,
): Promise<UsernameAvailability> {
  const validation = validatePublicUsername(rawUsername);
  if (!validation.ok) {
    return validation.error;
  }
  const existing = await prisma.publicProfile.findUnique({
    where: { username: validation.username },
    select: { userId: true },
  });
  if (!existing || existing.userId === currentUserId) {
    return 'available';
  }
  return 'taken';
}

/**
 * Upsert the caller's public-profile settings from a partial patch. Validates
 * every present field. A `username` collision surfaces as {@link
 * UsernameTakenError}; other validation failures surface as {@link
 * PublicProfileValidationError}. Renames simply overwrite `username` (the old
 * handle frees up; no redirect is created).
 */
export async function upsertPublicProfile(
  userId: number,
  patch: UpdatePublicProfileRequest,
): Promise<PublicProfileSettings> {
  const update: Prisma.PublicProfileUncheckedUpdateInput = {};
  let usernameForCreate: string | undefined;
  const extraCreate: Omit<
    Prisma.PublicProfileUncheckedCreateInput,
    'userId' | 'username'
  > = {};

  if (patch.username !== undefined) {
    const validation = validatePublicUsername(patch.username);
    if (!validation.ok) {
      throw new PublicProfileValidationError(
        `Invalid username (${validation.error})`,
      );
    }
    usernameForCreate = validation.username;
    update.username = validation.username;
  }

  if (patch.enabled !== undefined) {
    extraCreate.enabled = patch.enabled;
    update.enabled = patch.enabled;
  }

  if (patch.bio !== undefined) {
    if (
      patch.bio !== null &&
      patch.bio.length > PUBLIC_PROFILE_BIO_MAX_LENGTH
    ) {
      throw new PublicProfileValidationError('Bio is too long');
    }
    extraCreate.bio = patch.bio;
    update.bio = patch.bio;
  }

  if (patch.links !== undefined) {
    const validation = validateSocialLinks(patch.links);
    if (!validation.ok) {
      throw new PublicProfileValidationError(
        `Invalid links (${validation.error})`,
      );
    }
    const linksJson: Prisma.InputJsonValue = validation.links.map((link) => ({
      platform: link.platform,
      url: link.url,
    }));
    extraCreate.links = linksJson;
    update.links = linksJson;
  }

  if (patch.showCost !== undefined) {
    extraCreate.showCost = patch.showCost;
    update.showCost = patch.showCost;
  }

  if (patch.showHeatmap !== undefined) {
    extraCreate.showHeatmap = patch.showHeatmap;
    update.showHeatmap = patch.showHeatmap;
  }

  // The DB username column is non-null, so a first-ever create must carry one.
  // Reuse the existing handle when a patch does not rename; error clearly if the
  // caller tries to create a row without ever supplying a username.
  if (usernameForCreate === undefined) {
    const existing = await prisma.publicProfile.findUnique({
      where: { userId },
      select: { username: true },
    });
    if (!existing) {
      throw new PublicProfileValidationError(
        'A username is required to create a profile',
      );
    }
    usernameForCreate = existing.username;
  }

  try {
    const row = await prisma.publicProfile.upsert({
      where: { userId },
      create: { userId, username: usernameForCreate, ...extraCreate },
      update,
    });
    return toSettings(row);
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      throw new UsernameTakenError();
    }
    throw error;
  }
}
