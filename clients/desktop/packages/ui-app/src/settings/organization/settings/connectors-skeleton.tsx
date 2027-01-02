'use client';

import type { JSX, ReactNode } from 'react';
import {
  Button,
  EmptyStateRow,
  OverlayScrollArea,
  PageSearchField,
  PageSearchRow,
  SettingsSelect,
  Skeleton,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_ROW_CLASS,
  SettingsCard,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { RecommendedConnectorsCardSkeleton } from './recommended-connectors-skeleton';

export const SHARED_CONNECTIONS_TITLE = 'Shared connections';
export const SHARED_CONNECTIONS_SUBTITLE =
  'Signed in as the organization. People on its projects use them without the login.';
export const SHARED_CONNECTIONS_EMPTY =
  "The organization doesn't hold any connections yet";
export const CONNECT_A_TOOL_TITLE = 'Connect a tool';
export const CONNECT_A_TOOL_SUBTITLE =
  'Log in as the organization, then choose the projects that can use it.';
export const CONNECTION_USAGE_TITLE = 'Usage';
export const CONNECTION_USAGE_SUBTITLE =
  'Calls to the organization’s connections in the last 180 days. Their content isn’t kept.';
export const CONNECTION_USAGE_EMPTY =
  'The organization’s connections haven’t been used yet';

export function ConnectorRowsScroller({
  children,
  testId,
}: {
  children: ReactNode;
  testId?: string;
}): JSX.Element {
  return (
    <OverlayScrollArea
      className="-mx-4 max-h-88"
      contentClassName="px-4"
      edgeFadeSize={24}
      viewportProps={
        testId === undefined ? undefined : { 'data-testid': testId }
      }
    >
      {children}
    </OverlayScrollArea>
  );
}

const noop = (): void => undefined;

export function CatalogToolRow({
  name,
  available,
  disabled,
  onConnect,
  testKey,
}: {
  readonly name: string;
  readonly available: boolean;
  readonly disabled: boolean;
  readonly onConnect: () => void;
  readonly testKey?: string;
}): JSX.Element {
  return (
    <div
      className={SETTINGS_CARD_ROW_CLASS}
      data-testid={
        testKey === undefined
          ? undefined
          : `organization-connectors-catalog-${testKey}`
      }
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="truncate text-s font-medium fg-primary">{name}</p>
        {!available && (
          <p className="text-xs text-pretty fg-secondary">
            Connects as a bot, which isn&apos;t set up yet.
          </p>
        )}
      </div>
      <Button
        size="compact"
        variant="secondary"
        disabled={disabled || !available}
        onClick={onConnect}
        data-testid={
          testKey === undefined
            ? undefined
            : `organization-connectors-connect-${testKey}`
        }
      >
        Connect
      </Button>
    </div>
  );
}

const SAMPLE_CATALOG = Array.from({ length: 6 }, (_, index) => index);

function SampleSkeleton({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <Skeleton
      loading
      label={label}
      testId="settings-skeleton-form"
      className="w-full"
    >
      {children}
    </Skeleton>
  );
}

export function ConnectionUsageFiltersSample(): JSX.Element {
  return (
    <div className={`${SETTINGS_CARD_ROW_CLASS} flex-wrap justify-start`}>
      {['All connections', 'All projects', 'Everyone'].map((label) => (
        <SettingsSelect
          key={label}
          aria-label={label}
          width="wide"
          value=""
          onValueChange={noop}
          options={[{ value: '', label }]}
        />
      ))}
    </div>
  );
}

function ConnectionUsageSample(): JSX.Element {
  return (
    <div className={SETTINGS_CARD_ROW_CLASS}>
      <EmptyStateRow title={CONNECTION_USAGE_EMPTY} />
    </div>
  );
}

export function ConnectionUsageSkeleton(): JSX.Element {
  return (
    <SampleSkeleton label="Loading connection usage">
      <ConnectionUsageSample />
    </SampleSkeleton>
  );
}

export function ConnectorsSkeleton(): JSX.Element {
  return (
    <div className="flex flex-col gap-10">
      <div className="flex flex-col gap-4">
        <SampleSkeleton label="Loading connectors">
          <PageSearchRow>
            <PageSearchField
              aria-label="Search connectors"
              placeholder="Search connectors"
              value=""
              onValueChange={noop}
            />
          </PageSearchRow>
        </SampleSkeleton>
        <div className="flex flex-col gap-10">
          <SettingsCard
            title={SHARED_CONNECTIONS_TITLE}
            subtitle={SHARED_CONNECTIONS_SUBTITLE}
          >
            <SampleSkeleton label="Loading connections">
              <EmptyStateRow title={SHARED_CONNECTIONS_EMPTY} />
            </SampleSkeleton>
          </SettingsCard>
          <RecommendedConnectorsCardSkeleton canEdit />
          <SettingsCard
            title={CONNECT_A_TOOL_TITLE}
            subtitle={CONNECT_A_TOOL_SUBTITLE}
          >
            <SampleSkeleton label="Loading tools">
              <ConnectorRowsScroller>
                {SAMPLE_CATALOG.map((index) => (
                  <CatalogToolRow
                    key={index}
                    name="Sample tool"
                    available
                    disabled={false}
                    onConnect={noop}
                  />
                ))}
              </ConnectorRowsScroller>
            </SampleSkeleton>
          </SettingsCard>
        </div>
      </div>
      <SettingsCard
        title={CONNECTION_USAGE_TITLE}
        subtitle={CONNECTION_USAGE_SUBTITLE}
      >
        <SampleSkeleton label="Loading connection usage">
          <ConnectionUsageFiltersSample />
          <ConnectionUsageSample />
        </SampleSkeleton>
      </SettingsCard>
    </div>
  );
}
