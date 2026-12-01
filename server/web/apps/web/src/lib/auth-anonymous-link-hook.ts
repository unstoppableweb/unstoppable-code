import { mergeGuestIntoUser } from '@/lib/guest-merge-service';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const logger = loggerFor('auth-anonymous-link-hook');

/**
 * Stable log event for the fail-open branch. Alerting is defined as a
 * log-based metric on this string, so do not reword it casually.
 */
export const GUEST_LINK_MERGE_FAILED_EVENT = 'guest_link_merge_failed';

export interface AnonymousLinkAccountIds {
  /** Better Auth ids are strings; Canopy's `User.id` is a Postgres serial. */
  anonymousUserId: string;
  newUserId: string;
}

function toUserId(value: string): number | null {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Better Auth `anonymous` plugin `onLinkAccount` body, kept in a sibling module
 * so it can be unit-tested without instantiating the full `betterAuth` config.
 *
 * Runs when a browser guest completes a real sign-in or sign-up: re-owns the
 * guest's rows onto the real user and retires the guest shell (PR 1's
 * `mergeGuestIntoUser`, which does its own claim, deletes the guest's Better
 * Auth `Session` rows, and either deletes or tombstones the guest).
 *
 * **Fail-open, always.** The plugin awaits this hook inside its after-hook on
 * `/sign-in|/sign-up|/callback`, so a thrown error would turn a completed
 * sign-in into an error response for a user whose session cookie has ALREADY
 * been set — they would be signed in but told they were not. A merge that did
 * not happen costs the guest their throwaway state; a merge that breaks sign-in
 * costs them their account. The claim refusal `mergeGuestIntoUser` throws when
 * the guest is not an unmerged ACTIVE anonymous user is the expected shape of
 * "already merged / already retired", and is swallowed here for the same
 * reason. Mirrors the discipline in `desktop-oauth-service.ts`.
 */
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

  // Better Auth already skips its own delete for a same-user link; skipping the
  // transaction entirely keeps a no-op out of the database.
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
