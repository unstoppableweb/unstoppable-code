import { auth } from '@/lib/auth';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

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
  } catch {}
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

  try {
    await prisma.$transaction(async (tx) => {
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
