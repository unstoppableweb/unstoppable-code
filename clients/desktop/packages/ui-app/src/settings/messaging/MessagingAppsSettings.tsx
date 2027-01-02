'use client';

import type { JSX } from 'react';
import { DelayedLoadingPlaceholder } from '@canopy/ui-shared/components';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
import { DiscordMessagingApp } from '../discord/DiscordMessagingApp';
import { SlackMessagingApp } from '../slack/SlackLinkSettings';
import { TelegramMessagingApp } from '../telegram/TelegramMessagingApp';
import { MessagingAppsSection } from './MessagingAppsSection';
import { MessagingAppsSkeleton } from './messaging-apps-skeleton';
import { MESSAGING_APPS_TITLE } from './messaging-apps-copy';

export interface MessagingAppsSettingsProps {
  readonly userId: string;
  readonly channels: readonly MessagingChannelId[];
}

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
              <DiscordMessagingApp
                userId={userId}
                offered={channels.includes('discord')}
              >
                {(discord) => (
                  <MessagingAppsSection
                    channels={[slack, telegram, discord]}
                    loadingFallback={
                      <DelayedLoadingPlaceholder>
                        <MessagingAppsSkeleton channels={channels} />
                      </DelayedLoadingPlaceholder>
                    }
                  />
                )}
              </DiscordMessagingApp>
            )}
          </TelegramMessagingApp>
        )}
      </SlackMessagingApp>
    </section>
  );
}
