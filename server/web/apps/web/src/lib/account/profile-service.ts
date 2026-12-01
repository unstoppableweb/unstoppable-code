import { auth } from '@/lib/auth';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

/**
 * Profile mutation service for the signed-in user's own `name` / `image`.
 *
 * Writes go through Better Auth (`auth.api.updateUser`) so the cookie-cached
 * session stays consistent. If that endpoint is not exposed by the installed
 * Better Auth version, or it throws at runtime, we fall back to a direct
 * `prisma.user.update` and best-effort bust the cookie-cached session so the
 * new values surface on the next read.
 *
 * Authorization is the caller's responsibility: every write targets the
 * `userId` resolved from the session, never an id supplied in a request body.
 */

export interface UpdatedProfile {
  name: string;
  image: string | null;
}

const logger = loggerFor('profile-service');

interface UpdateUserProfileInput {
  userId: number;
  data: { name?: string; image?: string | null };
  headers: Headers;
}

type UpdateUserData = { name?: string; image?: string | null };

function hasUpdateUserApi(api: typeof auth.api): api is typeof auth.api & {
  updateUser: (options: {
    body: UpdateUserData;
    headers: Headers;
  }) => Promise<unknown>;
} {
  return 'updateUser' in api && typeof api.updateUser === 'function';
}

async function refreshSessionCache(headers: Headers): Promise<void> {
  try {
    await auth.api.getSession({ headers, query: { disableCookieCache: true } });
  } catch {
    // Best effort only: a stale cookie cache self-heals within its 300s TTL.
  }
}

export async function updateUserProfile(
  input: UpdateUserProfileInput,
): Promise<UpdatedProfile> {
  const data: UpdateUserData = {};

  if (input.data.name !== undefined) {
    data.name = input.data.name;
  }

  if (input.data.image !== undefined) {
    data.image = input.data.image;
  }

  let wroteThroughBetterAuth = false;

  if (hasUpdateUserApi(auth.api)) {
    try {
      await auth.api.updateUser({ body: data, headers: input.headers });
      wroteThroughBetterAuth = true;
    } catch (error) {
      // Fall back to a direct Prisma write below, but log so a misconfigured
      // Better Auth update path (e.g. an `image` field dropped by its update
      // allowlist) is observable rather than silently swallowed.
      logger.warn('auth.api.updateUser failed; falling back to Prisma', {
        error,
      });
      wroteThroughBetterAuth = false;
    }
  }

  if (!wroteThroughBetterAuth) {
    await prisma.user.update({ where: { id: input.userId }, data });
    await refreshSessionCache(input.headers);
  }

  // A member's own self-edit wins and CLEARS any existing org-scoped override for
  // the field(s) they changed, so their real global value becomes authoritative
  // again everywhere it is shown (`null` override = fall back to global). Only
  // rows that currently carry an override (`{ not: null }`) are touched, and only
  // this user's memberships — never another user's override. Best-effort: the
  // global write above is the source of truth and a failure here self-heals on
  // the member's next edit, so we log rather than fail the whole request if
  // clearing the overrides throws.
  try {
    await prisma.$transaction(async (tx) => {
      // Organizations first, in id order, like every membership writer: the
      // membership trigger takes each one anyway, but only after locking its row.
      const name = input.data.name !== undefined;
      const image = input.data.image !== undefined;
      await tx.$queryRaw`
        SELECT id FROM organizations WHERE id IN (
          SELECT organization_id FROM organization_users
          WHERE user_id = ${input.userId}
            AND ((${name} AND name_override IS NOT NULL)
              OR (${image} AND image_override IS NOT NULL))
        ) ORDER BY id FOR UPDATE
      `;
      if (input.data.name !== undefined) {
        await tx.organizationUser.updateMany({
          where: { userId: input.userId, nameOverride: { not: null } },
          data: { nameOverride: null },
        });
      }
      if (input.data.image !== undefined) {
        await tx.organizationUser.updateMany({
          where: { userId: input.userId, imageOverride: { not: null } },
          data: { imageOverride: null },
        });
      }
    });
  } catch (error) {
    logger.warn('Failed to clear org-scoped overrides after self-edit', {
      error,
    });
  }

  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { name: true, image: true },
  });

  return {
    name: user?.name ?? data.name ?? '',
    image: user ? user.image : (data.image ?? null),
  };
}
