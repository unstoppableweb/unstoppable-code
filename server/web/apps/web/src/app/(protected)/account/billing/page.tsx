import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { auth } from '@/lib/auth';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { AccountBillingPage as SharedAccountBillingPage } from '@canopy/ui-app/settings/billing/AccountBillingPage';
import { WebBillingSettingsSlotsProvider } from '@/components/billing/web-billing-settings-slots';

export default async function AccountBillingPage(): Promise<JSX.Element> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  if (!(await isCanopyBillingEnabledForBrowserUser(session.user))) {
    redirect('/account');
  }

  return (
    <WebBillingSettingsSlotsProvider>
      <SharedAccountBillingPage />
    </WebBillingSettingsSlotsProvider>
  );
}
