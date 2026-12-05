'use client';

import { Fragment, type JSX, type ReactNode } from 'react';
import {
  Button,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
} from '@canopy/ui-shared/components';
import { DESKTOP_DOWNLOAD_PATH } from '../../external-agents/paths';
import { useSettingsBrand, useSettingsHost } from '../host';
import {
  MESSAGING_NO_COMPUTER_TITLE,
  messagingAppsListTitle,
  messagingNoComputerText,
} from './messaging-apps-copy';

/** One row of the section, and the list it belongs in. */
export interface MessagingAppEntry {
  readonly key: string;
  readonly connected: boolean;
  readonly row: ReactNode;
}

/**
 * What one channel contributes to the section: its rows, the dialogs they
 * open (rendered beside the lists, so a row that moves lists never remounts
 * its dialog), and whether it is still reading. A channel that isn't
 * offered contributes {@link NO_MESSAGING_CHANNEL}.
 */
export interface MessagingChannelContribution {
  readonly entries: readonly MessagingAppEntry[];
  readonly overlays?: ReactNode;
  /** Still reading: its rows aren't known yet. */
  readonly loading: boolean;
  /**
   * Web, with no computer paired for agents and nothing linked: the section
   * says how to set one up instead of offering Connect.
   */
  readonly noComputer?: boolean;
}

export const NO_MESSAGING_CHANNEL: MessagingChannelContribution = {
  entries: [],
  loading: false,
};

/** Web, no computer paired for agents yet: how to get one. */
function NoComputerRow(): JSX.Element {
  const brand = useSettingsBrand();
  const host = useSettingsHost();
  const navigation = host.useNavigation();
  return (
    <SettingsRowsRow
      dataTestId="messaging-apps-no-computer"
      label={MESSAGING_NO_COMPUTER_TITLE}
      description={messagingNoComputerText(brand.displayName)}
      control={
        <Button
          size="compact"
          variant="secondary"
          onClick={() =>
            navigation.openExternal(
              `${host.webOrigin()}${DESKTOP_DOWNLOAD_PATH}`,
            )
          }
        >
          {`Download ${brand.displayName}`}
        </Button>
      }
    />
  );
}

/**
 * Settings → Connections → Messaging apps (CAN-9004): every offered
 * channel's rows in two lists, Connected then Not connected (forms.md). A
 * list with no rows isn't drawn, and with one list alone its heading is the
 * section's name. Rows join their list once their channel has been read, so
 * none starts in one list and jumps to the other. A channel that isn't
 * offered (its flag is off, or this deployment has no bot for it) has no
 * rows, and with no rows at all the section isn't drawn.
 */
export function MessagingAppsSection({
  channels,
  loadingFallback,
}: {
  readonly channels: readonly MessagingChannelContribution[];
  /** Shown while any channel is still reading. */
  readonly loadingFallback?: ReactNode;
}): JSX.Element | null {
  const overlays = channels.map((channel, index) =>
    channel.overlays === undefined ? null : (
      <Fragment key={index}>{channel.overlays}</Fragment>
    ),
  );
  if (channels.some((channel) => channel.loading))
    return (
      <>
        {loadingFallback ?? null}
        {overlays}
      </>
    );
  const entries = channels.flatMap((channel) => channel.entries);
  const connected = entries.filter((entry) => entry.connected);
  const offered = channels.filter(
    (channel) => channel.entries.length > 0 || channel.noComputer === true,
  );
  const noComputer =
    offered.length > 0 && offered.every((channel) => channel.noComputer);
  const notConnected = noComputer
    ? []
    : entries.filter((entry) => !entry.connected);
  if (connected.length === 0 && notConnected.length === 0 && !noComputer)
    return <>{overlays}</>;
  const both = connected.length > 0 && (notConnected.length > 0 || noComputer);
  return (
    <div className="flex flex-col gap-10" data-testid="messaging-apps">
      {connected.length > 0 ? (
        <SettingsRowsSection
          title={messagingAppsListTitle('connected', both)}
          dataTestId="messaging-apps-connected"
        >
          <SettingsRowsGroup>
            {connected.map((entry) => (
              <Fragment key={entry.key}>{entry.row}</Fragment>
            ))}
          </SettingsRowsGroup>
        </SettingsRowsSection>
      ) : null}
      {notConnected.length > 0 || noComputer ? (
        <SettingsRowsSection
          title={messagingAppsListTitle('not_connected', both)}
          dataTestId="messaging-apps-not-connected"
        >
          <SettingsRowsGroup>
            {noComputer ? (
              <NoComputerRow />
            ) : (
              notConnected.map((entry) => (
                <Fragment key={entry.key}>{entry.row}</Fragment>
              ))
            )}
          </SettingsRowsGroup>
        </SettingsRowsSection>
      ) : null}
      {overlays}
    </div>
  );
}
