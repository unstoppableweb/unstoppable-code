import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { AccountGitPage as SharedAccountGitPage } from '@canopy/ui-app/settings/github/AccountGitPage';
import { auth } from '@/lib/auth';
import { isCloudGitConnectOffered } from '@/lib/cloud/cloud-git-enabled';

export default async function AccountGitPage(): Promise<JSX.Element> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  if (!isCloudGitConnectOffered()) {
    redirect('/account');
  }

  return (
    <SharedAccountGitPage
      route={{ scope: 'account', page: 'git' }}
      page={{
        kind: 'account.git',
        data: { userId: session.user.id },
      }}
    />
  );
}
