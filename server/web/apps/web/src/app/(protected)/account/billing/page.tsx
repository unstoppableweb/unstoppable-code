import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { auth } from '@/lib/auth';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { AccountBillingPage as SharedAccountBillingPage } from '@canopy/ui-app/settings/billing/AccountBillingPage';
import { WebBillingSettingsSlotsProvider } from '@/components/billing/web-billing-settings-slots';

/**
 * AI Credits tab: the flag-gated personal wallet, payment method and billing
 * history. The tab is only surfaced when billing is enabled; this page
 * re-checks the same flag and redirects ineligible users back to the account
 * tab (a defense-in-depth guard for direct navigation to `/account/billing`).
 * A retired `?modal=subscription` link from a shipped build opens the page
 * with no modal.
 */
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

  // The shared page renders the wallet and history; the web slots add card
  // capture, checkout, the automatic top-up editor and the one-shot payment
  // intents a desktop handoff or in-app link opened this page with.
  return (
    <WebBillingSettingsSlotsProvider>
      <SharedAccountBillingPage />
    </WebBillingSettingsSlotsProvider>
  );
}
