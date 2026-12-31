'use client';

import type { JSX, ReactNode } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state';
import { BotsSnapshotProvider } from '@canopy/app-state/bots';
import { SnapshotBotIdentityDirectoryProvider } from '@canopy/ui-app/bot-identity';
import { SuggestionsProvider } from '@canopy/ui-app/suggestions';
import { useBotsLabsEnabled } from '@/components/bots/bots-labs';

export function RemoteControlClientProvider({
  client,
  children,
}: {
  client: CanopyClient;
  children: ReactNode;
}): JSX.Element {
  const botsLabsEnabled = useBotsLabsEnabled();
  return (
    <CanopyClientProvider client={client}>
      <BotsSnapshotProvider>
        <SnapshotBotIdentityDirectoryProvider enabled={botsLabsEnabled}>
          <SuggestionsProvider>{children}</SuggestionsProvider>
        </SnapshotBotIdentityDirectoryProvider>
      </BotsSnapshotProvider>
    </CanopyClientProvider>
  );
}
