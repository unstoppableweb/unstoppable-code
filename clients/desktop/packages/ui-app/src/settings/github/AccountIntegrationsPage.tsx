'use client';

import type { JSX } from 'react';
import { SettingsRowsSection } from '@canopy/ui-shared/components';
import {
  isMessagingChannelId,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import type { SettingsPageProps } from '../pages/page-props';
import { MessagingAppsSettings } from '../messaging/MessagingAppsSettings';
import { WebhooksSection } from '../webhook/WebhooksSection';
import { SlackSectionAbsent } from '../slack/SlackLinkSettings';
import { GitHubCloudSettings } from './GitHubCloudSettings';

/**
 * `/account/integrations` (Connections): the apps a person messages their
 * computer from, then Webhooks (message and workflow webhooks, each with its
 * own Add), then the accounts agents use. Messaging apps (CAN-9004)
 * lists each offered channel under one heading, in two lists: Connected
 * then Available. Accounts holds GitHub for cloud work, driven by the
 * single page-level connection controller, which also handles a GitHub
 * callback that landed on this page (`github_cloud=...`).
 *
 * Each section shows only where it is offered. The page data's flags are
 * optional for version skew: a missing `githubCloud` means on (the page had
 * only GitHub before), a missing `slack` means off, and a missing
 * `messagingChannels` means Slack alone where `slack` is on. The page's own
 * gate stays with each host's loader: web redirects to `/account`,
 * `settings.pageData` answers `not_found` when nothing is offered. Web still
 * renders the page for a visit from a Slack link (`?slack=`), so it can say
 * Slack isn't available instead of landing on Account with no word why.
 */
export function AccountIntegrationsPage({
  page,
}: SettingsPageProps<'account.integrations'>): JSX.Element {
  const { userId, githubCloud, slack, messagingChannels } = page.data;
  const channels: readonly MessagingChannelId[] =
    messagingChannels?.filter(isMessagingChannelId) ??
    (slack === true ? ['slack'] : []);
  // The personal webhook is listed under Webhooks, not Messaging apps.
  const messagingApps = channels.filter((channel) => channel !== 'webhook');
  // Where Slack isn't offered, its absence comes first: arriving from a
  // Slack link, it says why above everything else (and is empty otherwise).
  return (
    <div className="flex flex-col gap-10">
      {channels.includes('slack') ? null : <SlackSectionAbsent />}
      {messagingApps.length > 0 ? (
        <MessagingAppsSettings userId={userId} channels={messagingApps} />
      ) : null}
      <WebhooksSection
        userId={userId}
        messageOffered={channels.includes('webhook')}
      />
      {githubCloud === false ? null : (
        <SettingsRowsSection title="Accounts" dataTestId="connections-accounts">
          <GitHubCloudSettings userId={userId} />
        </SettingsRowsSection>
      )}
    </div>
  );
}
