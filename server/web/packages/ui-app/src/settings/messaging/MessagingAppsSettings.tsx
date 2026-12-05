'use client';

import type { JSX } from 'react';
import { DelayedLoadingPlaceholder } from '@canopy/ui-shared/components';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
import { DiscordMessagingApp } from '../discord/DiscordMessagingApp';
import { SlackMessagingApp } from '../slack/SlackLinkSettings';
import { TelegramMessagingApp } from '../telegram/TelegramMessagingApp';
import { WebhookMessagingApp } from '../webhook/WebhookMessagingApp';
import { MessagingAppsSection } from './MessagingAppsSection';
import { MESSAGING_APPS_TITLE } from './messaging-apps-copy';

export interface MessagingAppsSettingsProps {
  /** The signed-in session user; a change drops pending work and reloads. */
  readonly userId: string;
  /**
   * The channels the page offers this person: each one's flag is on and
   * this deployment has its bot. A channel not listed has no rows.
   */
  readonly channels: readonly MessagingChannelId[];
}

/**
 * Settings → Connections → Messaging apps (CAN-9004), shared by desktop and
 * web. Each channel contributes its rows; the section lists them. A channel
 * ticket adds its contribution here (CAN-9005 Telegram, CAN-9006 webhook,
 * CAN-9007 Discord), nested like Slack's so no hook runs conditionally.
 */
export function MessagingAppsSettings({
  userId,
  channels,
}: MessagingAppsSettingsProps): JSX.Element {
  return (
    <section
      aria-label={MESSAGING_APPS_TITLE}
      data-testid="messaging-apps-section"
    >
      <SlackMessagingApp userId={userId} offered={channels.includes('slack')}>
        {(slack) => (
          <TelegramMessagingApp
            userId={userId}
            offered={channels.includes('telegram')}
          >
            {(telegram) => (
              <WebhookMessagingApp
                userId={userId}
                offered={channels.includes('webhook')}
              >
                {(webhook) => (
                  <DiscordMessagingApp
                    userId={userId}
                    offered={channels.includes('discord')}
                  >
                    {(discord) => (
                      <MessagingAppsSection
                        channels={[slack, telegram, webhook, discord]}
                        loadingFallback={
                          <DelayedLoadingPlaceholder>
                            <span data-testid="messaging-apps-loading">
                              Loading messaging apps…
                            </span>
                          </DelayedLoadingPlaceholder>
                        }
                      />
                    )}
                  </DiscordMessagingApp>
                )}
              </WebhookMessagingApp>
            )}
          </TelegramMessagingApp>
        )}
      </SlackMessagingApp>
    </section>
  );
}
