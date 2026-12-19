'use client';

// ---------------------------------------------------------------------------
// The app-wide direct child (PR 4 of the sidebar overhaul).
//
// The rail's Bots section lists the controlled computer's Bots on every
// signed-in route, not only `/chat`, so the computer's child lives here,
// beside the app-wide attach, while the account's Bots Labs choice is on.
// `/chat` and the Marketplace reuse it through `useDirectComputerChild`
// rather than opening a second adapter for the same computer, and the
// registry is read once for every page through `BotsSnapshotProvider`.
// ---------------------------------------------------------------------------

import { useMemo, type JSX, type ReactNode } from 'react';
import { BotsSnapshotProvider } from '@canopy/app-state/bots';
import { useBotsLabsEnabled } from '@/components/bots/bots-labs';
import { resolveRemoteControlMode } from '@/lib/remote-control-direct/remote-control-mode';
import { useSelectedDirectComputerClient } from './direct-remote-control-provider';
import {
  SharedDirectComputerChildProvider,
  useOwnDirectComputerChild,
  type SharedDirectComputerChild,
} from './use-direct-computer-child';

const DIRECT_ROUTES = { direct: true } as const;

export function AppDirectComputerProvider({
  billingOn,
  children,
}: {
  /** As `/chat` resolves its mode, so both name the same computer. */
  readonly billingOn: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const direct = useSelectedDirectComputerClient();
  const botsLabsEnabled = useBotsLabsEnabled();
  const mode = useMemo(
    () =>
      resolveRemoteControlMode({
        routes: DIRECT_ROUTES,
        browser: direct.browser,
        state: direct.state,
        selection: direct.selection,
        hostUnsupported: direct.hostUnsupported,
        connectFailure: direct.connectFailure,
        billingOn,
      }),
    [
      direct.browser,
      direct.state,
      direct.selection,
      direct.hostUnsupported,
      direct.connectFailure,
      billingOn,
    ],
  );
  // Only the Bots section needs the computer on every route: without Bots
  // Labs, pages open the computer themselves as before.
  const computer =
    botsLabsEnabled && mode.kind === 'direct' ? mode.computer : null;
  const child = useOwnDirectComputerChild({ direct, computer });
  const client = direct.client;
  const deviceId = computer?.deviceId ?? null;
  const shared = useMemo(
    (): SharedDirectComputerChild | null =>
      client === null || deviceId === null ? null : { client, deviceId, child },
    [client, deviceId, child],
  );
  const adapter = child.child;
  return (
    <SharedDirectComputerChildProvider value={shared}>
      <BotsSnapshotProvider
        bots={adapter?.capabilities.bots === true ? adapter.bots : undefined}
      >
        {children}
      </BotsSnapshotProvider>
    </SharedDirectComputerChildProvider>
  );
}
