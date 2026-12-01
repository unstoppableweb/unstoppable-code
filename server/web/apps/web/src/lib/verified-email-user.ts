import type { Prisma } from '../../generated/client';
import { prisma } from '@/lib/prisma';

type UserLookupClient =
  | Pick<Prisma.TransactionClient, 'user'>
  | Pick<typeof prisma, 'user'>;

/** Resolve an active registered account that has verified ownership of email. */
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
  // Secondary verified-email rows are unique per user, not globally. Refuse an
  // ambiguous address instead of binding confidential access to whichever row
  // the database happens to return first.
  return matches.length === 1 ? matches[0] : null;
}
