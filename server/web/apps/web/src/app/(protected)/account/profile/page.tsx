import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import type { PublicProfileSettings } from '@canopy/protocol/settings/account';
import { PublicProfilePage } from '@canopy/ui-app/settings/account/PublicProfilePage';
import { auth } from '@/lib/auth';
import { getFreshSessionUser } from '@/lib/account/auth-gate-service';
import { getPublicProfileSettings } from '@/lib/profile/public-profile-settings-service';

export default async function AccountPublicProfilePage(): Promise<JSX.Element> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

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
