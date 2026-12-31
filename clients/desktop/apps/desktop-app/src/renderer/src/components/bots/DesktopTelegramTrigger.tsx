/**
 * This computer's Telegram link for a Bot (CAN-10499): the Triggers tab's
 * Telegram tab and the New Bot setup's step 4 (CAN-10623) read it the same
 * way, with the same setup steps.
 */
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

/**
 * Settings → Connections, where Telegram is connected, moved and paused. Bot
 * settings show in the Bot page's own window, which has no Settings, so it
 * opens on the web, signed in.
 */
const CONNECTIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

function openConnectionsOnWeb(): void {
  openAuthenticatedCloudPage(CONNECTIONS_PATH);
}

/**
 * The Telegram tab for this computer (CAN-10499): the person's Telegram link
 * as Connections reads it, compared with this computer's relay device, and
 * whether this computer listens for Telegram, which Turn on changes.
 */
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
  /** Absent where Answer Telegram messages isn't changed (step 4). */
  readonly onAnswersChange?: (answers: boolean) => void;
  /** Send Telegram here; step 4 leaves the move to the Triggers tab. */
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
    // Connect Telegram and Send Telegram here run the Connections row's
    // own writes in the tab (CAN-10612).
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

/** Telegram's one-time deep link opens in the person's browser. */
function openTelegramInBrowser(url: string): void {
  void window.api.browser.openExternal({ url });
}

/**
 * The signed-in account's link for step 4, keyed by the account so nothing
 * read for one account shows for another. Signed out there is no link read:
 * `render(undefined)`.
 */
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
