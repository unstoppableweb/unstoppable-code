import type { JSX } from 'react';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type { AccountTelegramLinkMoveResult } from '@canopy/protocol/settings/account-telegram-link';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import { settingsRouteToPath } from '@canopy/protocol/settings';
import {
  useBotTelegramTrigger,
  type BotTelegramTrigger,
} from '@canopy/ui-app/bots';
import { useMessagingThisComputer } from '@canopy/ui-app/settings/messaging';
import { DesktopMessagingAppsProvider } from '@/components/settings/hosted/DesktopMessagingAppsSettings';
import { useCanopyCloudAccountId } from '@/hooks/useCanopyCloudConnected';
import { useDesktopThisDeviceId } from '@/hooks/useDesktopThisDeviceId';
import { openAuthenticatedCloudPage } from '@/lib/openAuthenticatedCloudPage';

const CONNECTIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

function openConnectionsOnWeb(): void {
  openAuthenticatedCloudPage(CONNECTIONS_PATH);
}

export function DesktopTelegramTrigger({
  client,
  thisDeviceId,
  answers,
  onAnswersChange,
  moveHere = true,
  render,
}: {
  readonly client: AccountOrganizationSettingsClient;
  readonly thisDeviceId: string | null | undefined;
  readonly answers: boolean | null;
  readonly onAnswersChange?: (answers: boolean) => void;
  readonly moveHere?: boolean;
  readonly render: (telegram: BotTelegramTrigger) => JSX.Element;
}): JSX.Element {
  const here = useMessagingThisComputer();
  const { setListening } = here;
  const telegram = useBotTelegramTrigger({
    readLinks: () => client.read('account.telegram.link.read', {}),
    deviceId: thisDeviceId,
    here: 'this_computer',
    listening: here.listening('telegram'),
    answers,
    ...(onAnswersChange === undefined ? {} : { onAnswersChange }),
    onOpenConnections: openConnectionsOnWeb,
    startLink: (remoteId) =>
      client.write('account.telegram.link.start', { remoteId }),
    ...(moveHere
      ? {
          moveLink: (
            linkId: string,
            remoteId: string,
          ): Promise<AccountTelegramLinkMoveResult> =>
            client.write('account.telegram.link.move', { linkId, remoteId }),
        }
      : {}),
    openUrl: openTelegramInBrowser,
    ...(setListening === undefined
      ? {}
      : {
          setListening: (listening: boolean): Promise<void> =>
            setListening('telegram', listening),
        }),
  });
  return render(telegram);
}

function openTelegramInBrowser(url: string): void {
  void window.api.browser.openExternal({ url });
}

export function DesktopAccountTelegramTrigger({
  answers,
  render,
}: {
  readonly answers: boolean | null;
  readonly render: (telegram: BotTelegramTrigger | undefined) => JSX.Element;
}): JSX.Element {
  const canopy = useOptionalCanopyClient();
  const accountId = useCanopyCloudAccountId();
  const thisDeviceId = useDesktopThisDeviceId();
  const client =
    canopy?.capabilities.accountOrganizationSettings === true
      ? (canopy.settings ?? null)
      : null;
  if (client === null || accountId === null || accountId === '')
    return render(undefined);
  return (
    <DesktopMessagingAppsProvider key={accountId}>
      <DesktopTelegramTrigger
        client={client}
        thisDeviceId={thisDeviceId}
        answers={answers}
        moveHere={false}
        render={render}
      />
    </DesktopMessagingAppsProvider>
  );
}
