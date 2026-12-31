import { useMemo, type JSX, type ReactNode } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import {
  SlackConnectionSlotProvider,
  type SlackConnectionSlot,
  type SlackConnectionSlotProps,
} from '@canopy/ui-app/orchestrator/slack-connection-slot';
import { SettingsHostProvider } from '@canopy/ui-app/settings/host';
import { SlackAgentConnection } from '@canopy/ui-app/settings/slack';
import { useCanopyCloudAccountId } from '@/hooks/useCanopyCloudConnected';
import { useRemoteControlSubscription } from '@/hooks/useRemoteControlSubscription';
import {
  getRemoteControlApi,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';
import { useDesktopStandaloneSettingsHost } from '@/components/settings/hosted/DesktopSettingsHost';
import { DesktopMessagingAppsProvider } from '@/components/settings/hosted/DesktopMessagingAppsSettings';

function DesktopSlackAgentConnection({
  client,
  accountId,
  ...props
}: SlackConnectionSlotProps & {
  readonly client: AccountOrganizationSettingsClient;
  readonly accountId: string;
}): JSX.Element {
  const host = useDesktopStandaloneSettingsHost(client);
  return (
    <SettingsHostProvider host={host}>
      <DesktopMessagingAppsProvider>
        <SlackAgentConnection userId={accountId} {...props} />
      </DesktopMessagingAppsProvider>
    </SettingsHostProvider>
  );
}

/**
 * Supplies the Slack tab's connection row to the agent settings below: the
 * shared row over the Connections page's settings host and Slack ports, for
 * this computer. No row (so the tab hides while Slack isn't listening) when
 * signed out, on a host without account settings, or until this computer's
 * remote access state has loaded.
 */
export function DesktopSlackConnectionSlotProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const canopy = useOptionalCanopyClient();
  const accountId = useCanopyCloudAccountId();
  const client =
    canopy?.capabilities.accountOrganizationSettings === true
      ? (canopy.settings ?? null)
      : null;
  // The Orchestrator's window doesn't mirror main's remote access state, so
  // it wouldn't know this computer's relay device id, which names the
  // computer a Slack link reaches. Until main answers, a link to this
  // computer would read as Not connected and offer a second Connect. A
  // window without the bridge never answers, and has no id to wait for.
  useRemoteControlSubscription();
  const hydrated = useRemoteControlStore((store) => store.hydrated);
  const ready = hydrated || getRemoteControlApi() === null;
  const slot = useMemo<SlackConnectionSlot | null>(
    () =>
      client === null || accountId === null || accountId === '' || !ready
        ? null
        : (props): JSX.Element => (
            <DesktopSlackAgentConnection
              client={client}
              accountId={accountId}
              {...props}
            />
          ),
    [client, accountId, ready],
  );
  return (
    <SlackConnectionSlotProvider slot={slot}>
      {children}
    </SlackConnectionSlotProvider>
  );
}
