import { resolveAuthEmail } from '@/lib/auth/email-identity';
import { isUniqueConstraintError } from '@/lib/prisma-serializable';
import type { RootPrismaClient } from '@/lib/prisma';
import { ensurePersonalOrganization } from '@/lib/teams/personal-organization';
import {
  AccountExistsError,
  type AdminAccount,
  type CreateAdminStore,
  type ExistingAccount,
} from './create-admin';

const accountSelect = {
  id: true,
  email: true,
  isAnonymous: true,
  isServiceAccount: true,
} as const;

export function prismaCreateAdminStore(
  prisma: RootPrismaClient,
): CreateAdminStore {
  return {
    async findExisting(email): Promise<ExistingAccount | null> {
      const resolved = await resolveAuthEmail(prisma, email, {
        mode: 'sign-up',
      });
      if (!resolved?.matched) return null;
      return prisma.user.findUnique({
        where: { id: resolved.matched.id },
        select: accountSelect,
      });
    },

    async promote(id): Promise<AdminAccount> {
      return prisma.user.update({
        where: { id },
        data: { role: 'ADMIN', status: 'ACTIVE' },
        select: { id: true, email: true },
      });
    },

    async create({ email, name, passwordHash }): Promise<AdminAccount> {
      try {
        return await prisma.$transaction(async (tx) => {
          const user = await tx.user.create({
            data: {
              name,
              email,
              emailVerified: true,
              role: 'ADMIN',
              status: 'ACTIVE',
              isAnonymous: false,
              isServiceAccount: false,
            },
            select: accountSelect,
          });
          await tx.account.create({
            data: {
              userId: user.id,
              accountId: String(user.id),
              providerId: 'credential',
              password: passwordHash,
            },
          });
          await ensurePersonalOrganization(user, tx);
          return { id: user.id, email: user.email };
        });
      } catch (error) {
        if (isUniqueConstraintError(error))
          throw new AccountExistsError('Account already exists');
        throw error;
      }
    },
  };
}
