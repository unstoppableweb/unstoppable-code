import 'server-only';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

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
