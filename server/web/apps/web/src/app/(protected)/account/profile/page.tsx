import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import type { PublicProfileSettings } from '@canopy/protocol/settings/account';
import { PublicProfilePage } from '@canopy/ui-app/settings/account/PublicProfilePage';
import { auth } from '@/lib/auth';
import { getFreshSessionUser } from '@/lib/account/auth-gate-service';
import { getPublicProfileSettings } from '@/lib/profile/public-profile-settings-service';

/**
 * Public profile tab: the opt-in public page manager (handle + visibility, bio &
 * links, per-metric visibility, and the published-work manager), plus the card
 * that removes the desktop-synced Personal project list from the web. The
 * session/PENDING gate and the shared page header live in the account layout;
 * this page loads the first screen and renders the shared page under it.
 */
export default async function AccountPublicProfilePage(): Promise<JSX.Element> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  // Public-profile settings need the numeric user id (the better-auth session
  // user only carries the external id), so resolve the fresh account user.
  const accountUser = await getFreshSessionUser(await headers());
  let publicProfileSettings: PublicProfileSettings | null = null;
  if (accountUser) {
    publicProfileSettings = await getPublicProfileSettings(accountUser.id);
  }

  return (
    <PublicProfilePage
      route={{ scope: 'account', page: 'profile' }}
      page={{
        kind: 'account.profile',
        data: {
          initialSettings: publicProfileSettings,
          displayName: session.user.name,
          avatarUrl: session.user.image ?? null,
        },
      }}
    />
  );
}
