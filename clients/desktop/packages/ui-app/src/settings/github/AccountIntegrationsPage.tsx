'use client';

import type { JSX } from 'react';
import {
  isMessagingChannelId,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import { EmptyState, SettingsRowsSection } from '@canopy/ui-shared/components';
import { PluginsIcon } from '@canopy/ui-shared/icons/AppIcons';
import type { SettingsPageProps } from '../pages/page-props';
import { MessagingAppsSettings } from '../messaging/MessagingAppsSettings';
import { WebhooksSection } from '../webhook/WebhooksSection';
import { SlackSectionAbsent } from '../slack/SlackLinkSettings';
import { GitHubCloudSettings } from './GitHubCloudSettings';
import { GitHubOnGitPageSection } from './GitHubOnGitPageSection';

export function AccountIntegrationsPage({
  page,
}: SettingsPageProps<'account.integrations'>): JSX.Element {
  const { userId, githubCloud, gitPage, slack, messagingChannels } = page.data;
  const github =
    gitPage === true ? (
      githubCloud === false ? null : (
        <GitHubOnGitPageSection />
      )
    ) : githubCloud === false ? null : (
      <SettingsRowsSection title="Accounts" dataTestId="connections-accounts">
        <GitHubCloudSettings userId={userId} />
      </SettingsRowsSection>
    );
  const channels: readonly MessagingChannelId[] =
    messagingChannels?.filter(isMessagingChannelId) ??
    (slack === true ? ['slack'] : []);
  const messagingApps = channels.filter((channel) => channel !== 'webhook');
  return (
    <div className="flex flex-col gap-10">
      {channels.includes('slack') ? null : <SlackSectionAbsent />}
      {messagingApps.length > 0 ? (
        <MessagingAppsSettings userId={userId} channels={messagingApps} />
      ) : null}
      <WebhooksSection
        userId={userId}
        messageOffered={channels.includes('webhook')}
        whenAbsent={
          messagingApps.length === 0 && github === null ? (
            <EmptyState
              testId="connections-empty"
              art={PluginsIcon}
              title="Messaging apps and webhooks aren't available for your account."
            />
          ) : null
        }
      />
      {github}
    </div>
  );
}
