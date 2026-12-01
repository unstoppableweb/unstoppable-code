import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { getCurrentSessionUser } from '@/lib/session-user';
import { isUuid } from '@/lib/uuid';
import { isMobileUserAgent } from '@/lib/mobile-user-agent';
import {
  readMemberProfilePageData,
  type MemberProfilePageData,
} from '@/lib/settings/organization-page-data';

export type { MemberProfilePageData };

/**
 * Loader for `/organization/[orgId]/members/[userId]`. Mirrors `loadTeamPageData`:
 * validates both UUIDs and the session, then reads the profile through
 * `readMemberProfilePageData`, which the hosted settings endpoint shares.
 * Every gate (bad UUID, unauthed, non-member viewer, unknown subject)
 * resolves to `notFound()` so the page is invisible rather than leaking who
 * exists.
 */
export async function loadMemberProfilePageData(
  orgId: string,
  userId: string,
): Promise<MemberProfilePageData> {
  if (!isUuid(orgId) || !isUuid(userId)) {
    notFound();
  }

  const requestHeaders = await headers();
  const request = new Request('https://canopy.internal/member-profile', {
    headers: requestHeaders,
  });
  const authResult = await getCurrentSessionUser(request);
  if (!authResult.ok) {
    notFound();
  }

  const result = await readMemberProfilePageData(
    { user: authResult.user },
    orgId,
    userId,
    { mobileBrowser: isMobileUserAgent(requestHeaders.get('user-agent')) },
  );
  if (result.status !== 'ok') {
    notFound();
  }
  return result.data;
}
