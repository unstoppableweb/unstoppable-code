'use client';

import { Fragment, useId, type JSX, type ReactNode } from 'react';
import {
  Button,
  Count,
  Dot,
  Heading,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
} from '@canopy/ui-shared/components';
import { DESKTOP_DOWNLOAD_PATH } from '../../external-agents/paths';
import { useSettingsBrand, useSettingsHost } from '../host';
import {
  MESSAGING_APPS_TITLE,
  MESSAGING_AVAILABLE_LIST_TITLE,
  MESSAGING_CONNECTED_LIST_TITLE,
  MESSAGING_NO_COMPUTER_TITLE,
  messagingNoComputerText,
} from './messaging-apps-copy';
import { MessagingAppListContext } from './messaging-app-list';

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
 * One of the section's two lists: a small heading led by its dot (green for
 * Connected, grey for Available) and, on Connected from two rows, how many
 * are linked, over its rows. The rows learn which list they are in, so a
 * row that starts work can mark its logo.
 */
export function MessagingAppList({
  list,
  count,
  dataTestId,
  children,
}: {
  readonly list: 'connected' | 'available';
  /** How many are linked, shown from two; Connected only. */
  readonly count?: number;
  readonly dataTestId: string;
  readonly children: ReactNode;
}): JSX.Element {
  const headingId = useId();
  return (
    <section
      className="flex flex-col gap-2"
      aria-labelledby={headingId}
      data-testid={dataTestId}
    >
      <div className="flex items-center gap-2">
        <Dot tone={list === 'connected' ? 'success' : 'filter'} />
        <Heading level={3} variant="label" id={headingId}>
          {/* The count is in the heading, so it is part of the list's name.
              One linked row needs no count: the list shows it. */}
          <span className="inline-flex items-center gap-2">
            {list === 'connected'
              ? MESSAGING_CONNECTED_LIST_TITLE
              : MESSAGING_AVAILABLE_LIST_TITLE}
            {count !== undefined && count > 1 ? <Count value={count} /> : null}
          </span>
        </Heading>
      </div>
      <MessagingAppListContext.Provider value={list}>
        <SettingsRowsGroup>{children}</SettingsRowsGroup>
      </MessagingAppListContext.Provider>
    </section>
  );
}

/**
 * Settings → Connections → Messaging apps (CAN-9004): one section heading
 * over every offered channel's rows in two lists, Connected then Available
 * (forms.md), each under its own small heading. A list with no rows isn't
 * drawn. Rows join their list once their channel has been read, so none
 * starts in one list and jumps to the other. A channel that isn't offered
 * (its flag is off, or this deployment has no bot for it) has no rows, and
 * with no rows at all the section isn't drawn.
 */
export function MessagingAppsSection({
  channels,
  loadingFallback,
}: {
  readonly channels: readonly MessagingChannelContribution[];
  /** Shown while any channel is still reading. */
  readonly loadingFallback?: ReactNode;
}): JSX.Element | null {
  const headingId = useId();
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
  const available = noComputer
    ? []
    : entries.filter((entry) => !entry.connected);
  if (connected.length === 0 && available.length === 0 && !noComputer)
    return <>{overlays}</>;
  return (
    <div data-testid="messaging-apps">
      <SettingsRowsSection title={MESSAGING_APPS_TITLE} headingId={headingId}>
        <div className="flex flex-col gap-6">
          {connected.length > 0 ? (
            <MessagingAppList
              list="connected"
              count={connected.length}
              dataTestId="messaging-apps-connected"
            >
              {connected.map((entry) => (
                <Fragment key={entry.key}>{entry.row}</Fragment>
              ))}
            </MessagingAppList>
          ) : null}
          {available.length > 0 || noComputer ? (
            // The test id predates the "Available" name; goldens use it.
            <MessagingAppList
              list="available"
              dataTestId="messaging-apps-not-connected"
            >
              {noComputer ? (
                <NoComputerRow />
              ) : (
                available.map((entry) => (
                  <Fragment key={entry.key}>{entry.row}</Fragment>
                ))
              )}
            </MessagingAppList>
          ) : null}
        </div>
      </SettingsRowsSection>
      {overlays}
    </div>
  );
}
