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
