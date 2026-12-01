'use client';

import type { JSX, ReactNode } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state';
import { BotsSnapshotProvider } from '@canopy/app-state/bots';
import { SuggestionsProvider } from '@canopy/ui-app/suggestions';

/**
 * The Portal's client provider. Paired-desktop suggestion preferences gate
 * the composer hints (CAN-4343); without `suggestions_v1` nothing changes.
 * The Portal mounts no suggestion corner: its producers are desktop-only.
 * The paired desktop's Bot registry is read once here for the Bots section
 * and Bots list (CAN-8318), only when the client reports `capabilities.bots`.
 */
export function RemoteControlClientProvider({
  client,
  children,
}: {
  client: CanopyClient;
  children: ReactNode;
}): JSX.Element {
  return (
    <CanopyClientProvider client={client}>
      <BotsSnapshotProvider>
        <SuggestionsProvider>{children}</SuggestionsProvider>
      </BotsSnapshotProvider>
    </CanopyClientProvider>
  );
}
