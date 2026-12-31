import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { AccountPage } from '@canopy/ui-app/settings/account/AccountPage';
import { getRequestSession } from '@/lib/account/request-session';

export default async function AccountRoutePage(): Promise<JSX.Element> {
  const session = await getRequestSession();

  if (!session) {
    redirect('/login');
  }

  return (
    <AccountPage
      route={{ scope: 'account', page: 'account' }}
      page={{
        kind: 'account.account',
        data: {
          initialName: session.user.name,
          initialImage: session.user.image ?? null,
          role: session.user.role,
          email: session.user.email,
        },
      }}
    />
  );
}
