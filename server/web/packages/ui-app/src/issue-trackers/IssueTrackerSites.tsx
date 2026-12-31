import type { JSX } from 'react';
import type { IssueTrackerSiteConnection } from '@canopy/protocol/canopy-core';
import type { IssueTrackerProviderDescriptor } from '@canopy/protocol/issue-trackers';
import {
  Button,
  DetailMoreMenu,
  ProviderStatusDot,
  SettingsAddRow,
  SettingsMarkLabel,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsRowsRow,
  StatusLabel,
  type ProviderStatusDotTone,
  type SettingsRowFailure,
} from '@canopy/ui-shared/components';
import { IssueTrackerIcon } from '@canopy/ui-shared/icons';
import { LogoutIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

type SiteProvider = Pick<IssueTrackerProviderDescriptor, 'id' | 'label'>;

export interface IssueTrackerSitesViewProps {
  readonly provider: SiteProvider;
  readonly connections: readonly IssueTrackerSiteConnection[] | null;
  readonly failure?: SettingsRowFailure | null;
  readonly onConnect: () => void;
  readonly onReconnect: (connection: IssueTrackerSiteConnection) => void;
  readonly onDisconnect: (connection: IssueTrackerSiteConnection) => void;
}

const SITE_TONE: Readonly<
  Record<IssueTrackerSiteConnection['state'], ProviderStatusDotTone>
> = {
  connected: 'connected',
  reconnect: 'failed',
  unreachable: 'limited',
};

export function issueTrackerSiteName({
  site,
  linkHost,
}: Pick<IssueTrackerSiteConnection, 'site' | 'linkHost'>): string {
  return linkHost ?? site;
}

function SiteState({
  provider,
  connection: { account, state },
}: {
  readonly provider: SiteProvider;
  readonly connection: IssueTrackerSiteConnection;
}): JSX.Element {
  const name = <span className={REPLAY_BLOCK_CLASS}>{account}</span>;
  switch (state) {
    case 'connected':
      return <>Connected as {name}</>;
    case 'reconnect':
      return (
        <StatusLabel tone="attention">
          {provider.label} no longer accepts the API token for {name}
        </StatusLabel>
      );
    case 'unreachable':
      return (
        <>
          {"Couldn't reach this site. The API token for "}
          {name} is saved.
        </>
      );
  }
}

function SiteRow({
  provider,
  connection,
  onReconnect,
  onDisconnect,
}: Pick<
  IssueTrackerSitesViewProps,
  'provider' | 'onReconnect' | 'onDisconnect'
> & {
  readonly connection: IssueTrackerSiteConnection;
}): JSX.Element {
  const testId = `settings-${provider.id}-site-${connection.site}`;
  const name = issueTrackerSiteName(connection);
  return (
    <SettingsRowsRow
      dataTestId={testId}
      label={
        <SettingsMarkLabel
          mark={
            <IssueTrackerIcon providerId={provider.id} size="md" aria-hidden />
          }
          title={<span className="wrap-anywhere">{name}</span>}
          status={
            <ProviderStatusDot
              tone={SITE_TONE[connection.state]}
              data-testid={`${testId}-status`}
              data-status={connection.state}
            />
          }
          subtitle={<SiteState provider={provider} connection={connection} />}
        />
      }
      control={
        <>
          {connection.state === 'reconnect' ? (
            <Button
              size="compact"
              variant="secondary"
              onClick={() => onReconnect(connection)}
              data-testid={`${testId}-reconnect`}
            >
              Reconnect
            </Button>
          ) : null}
          <DetailMoreMenu
            name={name}
            variant="ghost"
            placement="bottom-right"
            triggerTestId={`${testId}-more`}
            menuTestId={`${testId}-menu`}
            items={[
              {
                id: 'disconnect',
                label: 'Disconnect',
                icon: <LogoutIcon size={16} aria-hidden />,
                testId: `${testId}-disconnect`,
                onSelect: () => onDisconnect(connection),
                destructive: true,
              },
            ]}
          />
        </>
      }
    />
  );
}

export function IssueTrackerSitesView({
  provider,
  connections,
  failure = null,
  onConnect,
  onReconnect,
  onDisconnect,
}: IssueTrackerSitesViewProps): JSX.Element {
  const testId = `settings-${provider.id}-connect`;
  if (connections === null || connections.length === 0) {
    const known = connections !== null && failure === null;
    return (
      <SettingsRowsRow
        dataTestId={`settings-${provider.id}`}
        label={
          <SettingsMarkLabel
            mark={
              <IssueTrackerIcon
                providerId={provider.id}
                size="md"
                aria-hidden
              />
            }
            title={provider.label}
            status={known ? <ProviderStatusDot tone="signed-out" /> : undefined}
            subtitle={
              failure ? (
                <SettingsRowFailureText failure={failure} />
              ) : known ? (
                'Not connected'
              ) : (
                'Checking your connections'
              )
            }
          />
        }
        control={
          failure ? (
            <SettingsRowFailureActions failure={failure} />
          ) : (
            <Button
              size="compact"
              variant="secondary"
              disabled={!known}
              onClick={onConnect}
              data-testid={testId}
            >
              Connect {provider.label}
            </Button>
          )
        }
      />
    );
  }
  return (
    <>
      {connections.map((connection) => (
        <SiteRow
          key={connection.site}
          provider={provider}
          connection={connection}
          onReconnect={onReconnect}
          onDisconnect={onDisconnect}
        />
      ))}
      {failure ? (
        <SettingsRowsRow
          label="Connections"
          description={<SettingsRowFailureText failure={failure} />}
          control={<SettingsRowFailureActions failure={failure} />}
        />
      ) : null}
      <SettingsAddRow
        label="Connect another site"
        onClick={onConnect}
        data-testid={testId}
      />
    </>
  );
}
