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

export class UsernameTakenError extends Error {
  constructor() {
    super('That username is already taken.');
    this.name = 'UsernameTakenError';
  }
}

export class PublicProfileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicProfileValidationError';
  }
}

export type UsernameAvailability =
  | 'available'
  | 'taken'
  | UsernameValidationError;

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

export async function getPublicProfileSettings(
  userId: number,
): Promise<PublicProfileSettings | null> {
  const row = await prisma.publicProfile.findUnique({ where: { userId } });
  return row ? toSettings(row) : null;
}

export async function getPublicProfileStatusForEmail(
  email: string,
): Promise<{ enabled: boolean } | null> {
  const row = await prisma.publicProfile.findFirst({
    where: { user: { email } },
    select: { enabled: true },
  });
  return row ? { enabled: row.enabled } : null;
}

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
