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

/**
 * The Integrations connectors' loading states, and the parts they share with
 * the loaded cards. Light so the organization Settings route skeleton can
 * draw them before the page's sections load.
 */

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

/**
 * A card's rows, capped at five and a half: an organization can hold, and
 * connect, many tools, and the page has more below. The cap cuts the sixth
 * row through its middle, so the list reads as scrollable and never ends on
 * a row's hairline just above the box's own edge. The scroller spans the
 * box's side inset so its overlay thumb rides the box's edge while the rows
 * keep theirs.
 */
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

/** One tool in Connect a tool: its name and its Connect button. */
export function CatalogToolRow({
  name,
  available,
  disabled,
  onConnect,
  testKey,
}: {
  readonly name: string;
  /** Whether it can connect here; a bot-only tool waits for its bot. */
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

/**
 * Enough sample tools to fill the scroller to its cap: the catalog lists the
 * curated tools, more than the cap shows.
 */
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

/** The filters row of the Usage card, which draws before its calls load. */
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

/**
 * The Usage card's calls while they load, as the unused organization's one
 * line, about as tall as a first call.
 */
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

/**
 * The connectors while they load, card for card as the loaded page lays them
 * out: the search row, Shared connections, Recommended connectors, Connect a
 * tool and Usage. Card titles show; their contents are bars.
 */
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
