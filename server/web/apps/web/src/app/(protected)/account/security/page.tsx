import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { SecurityPage } from '@canopy/ui-app/settings/account/SecurityPage';
import { auth } from '@/lib/auth';
import { browserSocialProviders } from '@/lib/auth/social-providers';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { isEmailPasswordAuthEnabledForBrowserUser } from '@/lib/feature-flags/email-password-auth';

export default async function AccountSecurityPage(): Promise<JSX.Element> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  const [brand, emailPasswordAuthEnabled] = await Promise.all([
    getBrandForCurrentRequest(),
    isEmailPasswordAuthEnabledForBrowserUser(session.user),
  ]);

  return (
    <SecurityPage
      route={{ scope: 'account', page: 'security' }}
      page={{
        kind: 'account.security',
        data: {
          brandDisplayName: brand.displayName,
          emailPasswordAuthEnabled,
          linkableProviders: browserSocialProviders(),
        },
      }}
    />
  );
}
