import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { AccountPage } from '@canopy/ui-app/settings/account/AccountPage';
import { getRequestSession } from '@/lib/account/request-session';

/**
 * Account tab: the owner's private identity (display name / avatar / role) plus
 * the sign-in email. The public profile and billing surfaces now live on their
 * own pages, and so does removing the Personal project list from the web (on
 * the Public profile tab). The session/PENDING gate and the shared page header live in the
 * account layout; this page renders only the content under it.
 */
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
