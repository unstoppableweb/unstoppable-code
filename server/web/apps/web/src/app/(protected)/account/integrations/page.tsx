import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { AccountIntegrationsPage as SharedAccountIntegrationsPage } from '@canopy/ui-app/settings/github/AccountIntegrationsPage';
import { auth } from '@/lib/auth';
import { isCloudGitConnectOffered } from '@/lib/cloud/cloud-git-enabled';
import { slackOffered } from '@/lib/slack/link/offered';
import { discordOffered } from '@/lib/discord/offered';
import { telegramOffered } from '@/lib/telegram/settings';
import { webhookOffered } from '@/lib/messaging-channels/webhook/offered';
import { messagingChannelsOffered } from '@/lib/settings/messaging-channels-offered';
import { stripGitHubCloudCallbackParams } from '@/lib/github/cloud-setup-outcome';

/**
 * Connections tab: the messaging apps people reach their computer from, and
 * webhooks (the shared page desktop renders too). GitHub for cloud work has
 * its own tab, Git: a GitHub callback that returns here, from an install or
 * link started before the move, continues there with its query intact.
 *
 * The tab is only surfaced when this deployment offers Cloud Git (the page
 * then links to Git), or a messaging channel or the webhook is offered to
 * this person. This page re-checks the same rule and redirects back to the
 * account tab otherwise (a defense-in-depth guard for direct navigation to
 * `/account/integrations`, the same convention the Billing page follows), so
 * the page, the rail and the Cloud routes always agree. A visit from a Slack
 * link (`/slack/connect`, which adds `?slack=`) still renders the page, whose
 * only content is then a notice that Slack isn't available for this account
 * (CAN-7606). The session/PENDING gate and the shared page header live in
 * the account layout.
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

  const query = await searchParams;
  const githubCloud = isCloudGitConnectOffered();
  // Forwarded only where the Git page is offered: elsewhere /account/git
  // would bounce to /account and drop the outcome.
  if (githubCloud) {
    const callback = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined) callback.append(name, item);
      }
    }
    if (stripGitHubCloudCallbackParams(new URLSearchParams(callback))) {
      redirect(`/account/git?${callback.toString()}`);
    }
  }

  const flagUser = {
    ...session.user,
    isAnonymous: session.user.isAnonymous === true,
  };
  const [slack, telegram, webhook, discord] = await Promise.all([
    slackOffered(flagUser),
    telegramOffered(flagUser),
    webhookOffered(flagUser),
    discordOffered(flagUser),
  ]);
  if (
    !githubCloud &&
    !slack &&
    !telegram &&
    !webhook &&
    !discord &&
    query.slack === undefined
  ) {
    redirect('/account');
  }

  return (
    <SharedAccountIntegrationsPage
      route={{ scope: 'account', page: 'integrations' }}
      page={{
        kind: 'account.integrations',
        data: {
          userId: session.user.id,
          githubCloud,
          gitPage: true,
          slack,
          messagingChannels: messagingChannelsOffered({
            slack,
            telegram,
            webhook,
            discord,
          }),
        },
      }}
    />
  );
}
