import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { AccountIntegrationsPage as SharedAccountIntegrationsPage } from '@canopy/ui-app/settings/github/AccountIntegrationsPage';
import { auth } from '@/lib/auth';
import { isCloudGitConnectOffered } from '@/lib/cloud/cloud-git-enabled';
import { slackOffered } from '@/lib/slack/link/offered';

/**
 * Integrations tab: connections to third parties that work on the user's
 * behalf: GitHub for cloud work, and Slack (CAN-7606) where it is offered
 * (the shared page desktop renders too).
 *
 * The tab is only surfaced when this deployment offers Cloud Git or Slack is
 * offered to this person; this page re-checks the same rule and redirects
 * back to the account tab otherwise (a defense-in-depth guard for direct navigation to
 * `/account/integrations`, the same convention the Billing page follows), so
 * the page, the rail and the Cloud routes always agree. A visit from a Slack
 * link (`/slack/connect`, which adds `?slack=`) still renders the page, whose
 * only content is then a notice that Slack isn't available for this account
 * (CAN-7606). The session/PENDING
 * gate and the shared page header live in the account layout.
 */
export default async function AccountIntegrationsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<JSX.Element> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  const githubCloud = isCloudGitConnectOffered();
  const slack = await slackOffered({
    ...session.user,
    isAnonymous: session.user.isAnonymous === true,
  });
  if (!githubCloud && !slack && (await searchParams).slack === undefined) {
    redirect('/account');
  }

  return (
    <SharedAccountIntegrationsPage
      route={{ scope: 'account', page: 'integrations' }}
      page={{
        kind: 'account.integrations',
        data: { userId: session.user.id, githubCloud, slack },
      }}
    />
  );
}
