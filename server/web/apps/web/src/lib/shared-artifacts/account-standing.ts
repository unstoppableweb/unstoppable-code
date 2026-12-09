import 'server-only';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

/**
 * Whether `userId` names an active account that is not a guest: the
 * publisher a signed-out read of a public link rests on. A missing id or
 * account, and a failed read, answer false, so a link whose publisher is gone
 * stops reading.
 */
export async function isActiveSignedInAccount(
  userId: number | null,
): Promise<boolean> {
  if (userId === null) return false;
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { status: true, isAnonymous: true },
    });
    return user !== null && user.status === 'ACTIVE' && !user.isAnonymous;
  } catch (error) {
    loggerFor('shared-artifacts').warn('Shared artifact account read failed', {
      error,
    });
    return false;
  }
}
