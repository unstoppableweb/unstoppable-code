import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { AccountGitPage as SharedAccountGitPage } from '@canopy/ui-app/settings/github/AccountGitPage';
import { auth } from '@/lib/auth';
import { isCloudGitConnectOffered } from '@/lib/cloud/cloud-git-enabled';

/**
 * Git tab: GitHub for cloud work (the shared page desktop renders too, with
 * this computer's Git settings under it). Surfaced only where this
 * deployment offers Cloud Git; a direct visit elsewhere redirects to the
 * account tab, the same convention the Billing page follows. The GitHub
 * install and link callbacks return here. The session/PENDING gate and the
 * shared page header live in the account layout.
 */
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
