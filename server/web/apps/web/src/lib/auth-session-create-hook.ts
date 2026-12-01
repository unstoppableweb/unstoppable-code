import { prisma } from '@/lib/prisma';

interface UserOwnedAuthRecord {
  userId: string | number;
}

function numericUserId(record: UserOwnedAuthRecord): number | null {
  const id =
    typeof record.userId === 'number' ? record.userId : Number(record.userId);
  return Number.isSafeInteger(id) ? id : null;
}

async function rejectServiceAccountOwnedRecord(
  record: UserOwnedAuthRecord,
): Promise<false | undefined> {
  const id = numericUserId(record);
  if (id === null) return undefined;

  const user = await prisma.user.findUnique({
    where: { id },
    select: { isServiceAccount: true },
  });

  return user?.isServiceAccount ? false : undefined;
}

/**
 * Better Auth database hook that prevents API-only service accounts from
 * receiving browser or bearer sessions.
 */
export async function rejectServiceAccountSessionCreate(
  session: UserOwnedAuthRecord,
): Promise<false | undefined> {
  return rejectServiceAccountOwnedRecord(session);
}

/**
 * Better Auth database hook that prevents social, OAuth, or credential
 * identities from being linked to an API-only service account.
 */
export async function rejectServiceAccountAccountLink(
  account: UserOwnedAuthRecord,
): Promise<false | undefined> {
  return rejectServiceAccountOwnedRecord(account);
}
