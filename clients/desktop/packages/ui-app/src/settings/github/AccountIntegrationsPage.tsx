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

/**
 * `/account/integrations` (Connections): the apps a person messages their
 * computer from, then Webhooks (message and workflow webhooks, each with its
 * own Add). Messaging apps (CAN-9004) lists each offered channel under one
 * heading, in two lists: Connected then Available. GitHub has its own page,
 * Git (`/account/git`). A server with that page sends `gitPage`, and this
 * page then only links to it; from an older server it keeps the GitHub card.
 *
 * Each section shows only where it is offered. The page data's flags are
 * optional for version skew: a missing `slack` means off, and a missing
 * `messagingChannels` means Slack alone where `slack` is on. The page's own
 * gate stays with each host's loader: web redirects to `/account`,
 * `settings.pageData` answers `not_found` when nothing is offered. Web still
 * renders the page for a visit from a Slack link (`?slack=`), so it can say
 * Slack isn't available instead of landing on Account with no word why.
 */
export function AccountIntegrationsPage({
  page,
}: SettingsPageProps<'account.integrations'>): JSX.Element {
  const { userId, githubCloud, gitPage, slack, messagingChannels } = page.data;
  // A server with the Git page sends `gitPage`: Connections then only points
  // there. An older server without it still serves GitHub here, so the card
  // stays (a missing `githubCloud` means on, as before the Git page).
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
        // Never a blank page: with no messaging app, webhook or GitHub row
        // offered, the page says so.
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
