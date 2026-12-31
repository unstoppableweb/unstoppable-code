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

export interface MessagingAppEntry {
  readonly key: string;
  readonly connected: boolean;
  readonly row: ReactNode;
}

export interface MessagingChannelContribution {
  readonly entries: readonly MessagingAppEntry[];
  readonly overlays?: ReactNode;
  readonly loading: boolean;
  readonly noComputer?: boolean;
}

export const NO_MESSAGING_CHANNEL: MessagingChannelContribution = {
  entries: [],
  loading: false,
};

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

export function MessagingAppList({
  list,
  count,
  dataTestId,
  children,
}: {
  readonly list: 'connected' | 'available';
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

export function MessagingAppsSection({
  channels,
  loadingFallback,
}: {
  readonly channels: readonly MessagingChannelContribution[];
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
