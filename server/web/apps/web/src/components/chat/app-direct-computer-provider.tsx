'use client';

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
