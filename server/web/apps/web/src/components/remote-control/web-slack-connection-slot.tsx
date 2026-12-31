'use client';

import { useMemo, type JSX, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import {
  SlackConnectionSlotProvider,
  type SlackConnectionSlot,
} from '@canopy/ui-app/orchestrator/slack-connection-slot';

const SlackAgentConnection = dynamic(
  () =>
    import('@canopy/ui-app/settings/slack').then(
      (module) => module.SlackAgentConnection,
    ),
  { ssr: false },
);

export function WebSlackConnectionSlotProvider({
  accountKey,
  deviceId,
  children,
}: {
  readonly accountKey: string;
  readonly deviceId: string | null;
  readonly children: ReactNode;
}): JSX.Element {
  const slot = useMemo<SlackConnectionSlot | null>(
    () =>
      deviceId === null
        ? null
        : function WebSlackAgentConnection(props): ReactNode {
            return (
              <SlackAgentConnection
                userId={accountKey}
                computerDeviceId={deviceId}
                {...props}
              />
            );
          },
    [accountKey, deviceId],
  );
  return (
    <SlackConnectionSlotProvider slot={slot}>
      {children}
    </SlackConnectionSlotProvider>
  );
}
