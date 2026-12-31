import type { Prisma } from '../../generated/client';
import { prisma } from '@/lib/prisma';

type UserLookupClient =
  | Pick<Prisma.TransactionClient, 'user'>
  | Pick<typeof prisma, 'user'>;

export async function findActiveUserByVerifiedEmail(
  email: string,
  client: UserLookupClient = prisma,
) {
  const matches = await client.user.findMany({
    where: {
      status: 'ACTIVE',
      isAnonymous: false,
      OR: [
        { emailVerified: true, email: { equals: email, mode: 'insensitive' } },
        {
          verifiedEmails: {
            some: { email: { equals: email, mode: 'insensitive' } },
          },
        },
      ],
    },
    select: {
      id: true,
      externalId: true,
      name: true,
      image: true,
      email: true,
    },
    orderBy: { id: 'asc' },
    take: 2,
  });
  return matches.length === 1 ? matches[0] : null;
}
