'use client';

import type { JSX } from 'react';
import {
  Button,
  SettingsRowsSection,
  Skeleton,
} from '@canopy/ui-shared/components';
import {
  messagingChannel,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import { MessagingAppList } from './MessagingAppsSection';
import { MessagingAppRow } from './MessagingAppRow';
import { MESSAGING_APPS_TITLE } from './messaging-apps-copy';

const noop = (): void => undefined;

export function MessagingAppsSkeleton({
  channels,
}: {
  readonly channels: readonly MessagingChannelId[];
}): JSX.Element {
  return (
    <SettingsRowsSection title={MESSAGING_APPS_TITLE}>
      <Skeleton loading label="Loading messaging apps">
        <div className="flex flex-col gap-6">
          <MessagingAppList list="available" dataTestId="messaging-apps-sample">
            {channels.map((channel) => (
              <MessagingAppRow
                key={channel}
                channel={channel}
                title={messagingChannel(channel).label}
                state="Message the bot to start work"
                fix={
                  <Button size="compact" variant="secondary" onClick={noop}>
                    Connect
                  </Button>
                }
                testIdPrefix={`messaging-sample-${channel}`}
              />
            ))}
          </MessagingAppList>
        </div>
      </Skeleton>
    </SettingsRowsSection>
  );
}
