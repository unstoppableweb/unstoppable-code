'use client';

import { useMemo, type JSX, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import {
  SlackConnectionSlotProvider,
  type SlackConnectionSlot,
} from '@canopy/ui-app/orchestrator/slack-connection-slot';

// Only an agent's Slack tab renders it, so it loads with the first one.
const SlackAgentConnection = dynamic(
  () =>
    import('@canopy/ui-app/settings/slack').then(
      (module) => module.SlackAgentConnection,
    ),
  { ssr: false },
);

/**
 * The Slack connection row of an agent's Slack tab in web Remote Control:
 * the shared row for the computer being controlled, over the signed-in
 * layout's settings host. Connect continues on the Connections page in the
 * browser.
 */
export function WebSlackConnectionSlotProvider({
  accountKey,
  deviceId,
  children,
}: {
  /** The owning account's key; a change starts the row over. */
  readonly accountKey: string;
  /** The controlled computer's relay device id, or null with none. */
  readonly deviceId: string | null;
  readonly children: ReactNode;
}): JSX.Element {
  // Until the controlled computer's id is known, no link can be matched to
  // it: no row, so the tab doesn't offer a second Connect.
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
