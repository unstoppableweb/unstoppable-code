import { useMemo, type JSX } from 'react';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  linearConnectionPort,
  useLinearTriggerConnection,
  type LinearTriggerConnection,
} from '@canopy/ui-app/bots';
import { useCanopyCloudAccountId } from '@/hooks/useCanopyCloudConnected';
import { useDesktopThisDeviceId } from '@/hooks/useDesktopThisDeviceId';
import { desktopSignedOutLinearConnection } from '@/lib/bots/desktop-linear-log-in';

function openLinearInBrowser(url: string): void {
  void window.api.browser.openExternal({ url });
}

export function DesktopLinearConnection({
  client,
  thisDeviceId,
  render,
}: {
  readonly client: AccountOrganizationSettingsClient;
  readonly thisDeviceId: string | null | undefined;
  readonly render: (linear: LinearTriggerConnection) => JSX.Element;
}): JSX.Element {
  const port = useMemo(() => linearConnectionPort(client), [client]);
  const linear = useLinearTriggerConnection({
    client: port,
    thisDeviceId,
    openExternal: openLinearInBrowser,
  });
  return render(linear);
}

export function DesktopAccountLinearConnection({
  render,
}: {
  readonly render: (linear: LinearTriggerConnection) => JSX.Element;
}): JSX.Element {
  const canopy = useOptionalCanopyClient();
  const accountId = useCanopyCloudAccountId();
  const thisDeviceId = useDesktopThisDeviceId();
  const client =
    canopy?.capabilities.accountOrganizationSettings === true
      ? (canopy.settings ?? null)
      : null;
  if (client === null || accountId === null || accountId === '')
    return render(desktopSignedOutLinearConnection(client, accountId));
  return (
    <DesktopLinearConnection
      key={accountId}
      client={client}
      thisDeviceId={thisDeviceId}
      render={render}
    />
  );
}
