'use client';

import type { JSX, ReactNode } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state';
import { BotsSnapshotProvider } from '@canopy/app-state/bots';
import { SnapshotBotIdentityDirectoryProvider } from '@canopy/ui-app/bot-identity';
import { SuggestionsProvider } from '@canopy/ui-app/suggestions';
import { useBotsLabsEnabled } from '@/components/bots/bots-labs';

/**
 * The Portal's client provider. Paired-desktop suggestion preferences gate
 * the composer hints (CAN-4343); without `suggestions_v1` nothing changes.
 * The Portal mounts no suggestion corner: its producers are desktop-only.
 * The paired desktop's Bot registry is read once here for the Bots section
 * and Bots list (CAN-8318), only when the client reports `capabilities.bots`.
 * That same read names Bots on the shared surfaces while the account's Bots
 * Labs choice is on (CAN-10102): the Orchestrator's custom name and avatar,
 * and Bot senders. Without it every surface says "Orchestrator".
 */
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
