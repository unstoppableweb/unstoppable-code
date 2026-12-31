import { mergeGuestIntoUser } from '@/lib/guest-merge-service';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const logger = loggerFor('auth-anonymous-link-hook');

export const GUEST_LINK_MERGE_FAILED_EVENT = 'guest_link_merge_failed';

export interface AnonymousLinkAccountIds {
  anonymousUserId: string;
  newUserId: string;
}

function toUserId(value: string): number | null {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function handleAnonymousAccountLink(
  ids: AnonymousLinkAccountIds,
): Promise<void> {
  const guestUserId = toUserId(ids.anonymousUserId);
  const realUserId = toUserId(ids.newUserId);

  if (guestUserId === null || realUserId === null) {
    logger.error(GUEST_LINK_MERGE_FAILED_EVENT, {
      reason: 'unparseable-user-id',
      anonymousUserId: ids.anonymousUserId,
      newUserId: ids.newUserId,
    });
    return;
  }

  if (guestUserId === realUserId) {
    return;
  }

  try {
    await prisma.$transaction((tx) =>
      mergeGuestIntoUser(guestUserId, realUserId, tx),
    );
  } catch (error) {
    logger.error(GUEST_LINK_MERGE_FAILED_EVENT, {
      reason: 'merge-threw',
      error,
      guestUserId,
      realUserId,
    });
  }
}
