import { useState, type ComponentType, type JSX, type ReactNode } from 'react';
import type { RecommendedConnectorScopeEntry } from '@canopy/protocol/canopy-core';
import {
  CustomizeInstalledList,
  CustomizeRowFrame,
  customizeRowDomId,
  CustomizeRowName,
  type CustomizeRowMenuItem,
  type CustomizeRowSplitAction,
  CustomizeRowSplitButton,
  CustomizeRowStatusLine,
  CustomizeRowSubtitle,
  CustomizeSection,
  Disclosure,
  Dot,
  EntrySurfaceIcon,
  type McpServerLogoProps,
  Tooltip,
} from '@canopy/ui-shared/components';
import type { UnifiedPluginEntry } from '@canopy/ui-shared/lib';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { CUSTOMIZE_INSTALLED_PREVIEW_LIMIT } from './customizeSections';
import { recommendedScopeKey } from './mcp-needs-you-model';
import { recommendedConnectorsOwner } from './recommended-connector-cues';

/** The connector's own catalog entry, whose page a tile opens. */
export interface RecommendedConnectorEntry {
  readonly value: UnifiedPluginEntry;
  readonly open: () => void;
  readonly href?: string;
}

/** Finds a connector's catalog entry by its curated server key. */
export type RecommendedConnectorEntryFor = (
  serverKey: string,
) => RecommendedConnectorEntry | undefined;

/** Who one scope recommends a connector for. */
export function ScopeMetadata({
  scope,
}: {
  readonly scope: RecommendedConnectorScopeEntry;
}): JSX.Element {
  return scope.kind === 'project' ? (
    <>
      Recommended for{' '}
      <span className={REPLAY_MASK_CLASS}>{scope.projectName}</span>
    </>
  ) : (
    <>
      Recommended for all{' '}
      <span className={REPLAY_MASK_CLASS}>{scope.organizationName}</span>{' '}
      projects
    </>
  );
}

/** Who a connector is recommended for, on one line; a tooltip names several. */
function ScopeLine({
  scopes,
}: {
  readonly scopes: readonly RecommendedConnectorScopeEntry[];
}): JSX.Element {
  const [only] = scopes;
  if (scopes.length === 1 && only !== undefined)
    return (
      <span className="min-w-0 truncate">
        <ScopeMetadata scope={only} />
      </span>
    );
  const organizations = new Set(scopes.map((scope) => scope.organizationId));
  const whole = scopes.find((scope) => scope.kind === 'organization');
  return (
    <Tooltip
      label={
        <span className={`flex flex-col ${REPLAY_BLOCK_CLASS}`}>
          {scopes.map((scope) => (
            <span key={recommendedScopeKey(scope)}>
              {scope.kind === 'project'
                ? scope.projectName
                : `All ${scope.organizationName} projects`}
            </span>
          ))}
        </span>
      }
      clamp={false}
      allowShrink
      className="pointer-events-auto"
    >
      <span className="min-w-0 truncate">
        {whole === undefined ? (
          `Recommended for ${scopes.length} projects`
        ) : organizations.size === 1 ? (
          <ScopeMetadata scope={whole} />
        ) : (
          `Recommended for projects in ${organizations.size} organizations`
        )}
      </span>
    </Tooltip>
  );
}

export interface RecommendedConnectorTileProps {
  /** Which band the tile is in, so repeated connectors keep unique ids. */
  readonly sectionId: string;
  readonly serverKey: string;
  readonly name: string;
  readonly logoUrl?: string | null;
  readonly desktopOnly: boolean;
  readonly scopes: readonly RecommendedConnectorScopeEntry[];
  /** The status line under the scopes, such as a failure with Try again. */
  readonly status?: ReactNode;
  readonly action: CustomizeRowSplitAction;
  /** The caret's menu; empty shows no caret. */
  readonly menuItems: readonly CustomizeRowMenuItem[];
  readonly entry?: RecommendedConnectorEntry;
  readonly McpServerLogoComponent?: ComponentType<McpServerLogoProps>;
  readonly testId: string;
  readonly menuTestId: string;
}

/**
 * One recommended connector as a Customize grid card (CAN-10195): the same
 * card on All's "Recommended by" and on MCP servers, in the same grid, so a
 * card never stretches across the row on one tab and not the other.
 */
export function RecommendedConnectorTile({
  sectionId,
  serverKey,
  name,
  logoUrl,
  desktopOnly,
  scopes,
  status,
  action,
  menuItems,
  entry,
  McpServerLogoComponent,
  testId,
  menuTestId,
}: RecommendedConnectorTileProps): JSX.Element {
  // Apart from the same connector's own card further down.
  const rowId = `${sectionId}:${serverKey}`;
  const domId = customizeRowDomId(sectionId, serverKey);
  const surface = entry?.value.surface ?? (desktopOnly ? 'desktop' : null);
  return (
    <CustomizeRowFrame
      entryId={rowId}
      domId={domId}
      testId={testId}
      primaryTestId={`customize-row-${rowId}`}
      logo={
        McpServerLogoComponent ? (
          <McpServerLogoComponent
            curatedKey={serverKey}
            logoUrl={logoUrl ?? undefined}
            name={name}
            size={28}
            fallback="monogram"
            shape="tile"
            plate
            fit="contain"
          />
        ) : undefined
      }
      title={
        <CustomizeRowName
          entryId={rowId}
          name={name}
          description={entry?.value.description}
          type={{ kind: 'app', label: 'MCP' }}
        >
          {surface !== null && (
            <EntrySurfaceIcon
              surface={surface}
              testId={`plugins-surface-${rowId}`}
            />
          )}
        </CustomizeRowName>
      }
      lines={
        <span className="flex min-w-0 flex-col gap-0.5">
          <CustomizeRowSubtitle entryId={rowId}>
            <ScopeLine scopes={scopes} />
          </CustomizeRowSubtitle>
          {status !== undefined && status !== null && (
            <CustomizeRowStatusLine entryId={rowId}>
              {status}
            </CustomizeRowStatusLine>
          )}
        </span>
      }
      onSelect={entry?.open}
      href={entry?.href}
      description={entry?.value.description}
      controls={
        <CustomizeRowSplitButton
          entryName={name}
          idPrefix={domId}
          action={action}
          items={menuItems}
          testId={menuTestId}
        />
      }
    />
  );
}

export interface RecommendedConnectorsBandProps<
  Item extends { readonly id: string },
> {
  /** The band's DOM id; its heading is `${domId}-heading`. */
  readonly domId: string;
  /** The list's section id, as the grid's test id names it. */
  readonly sectionId: string;
  /** What decides "Recommended by <organization>". */
  readonly owners: readonly {
    readonly scopes: readonly RecommendedConnectorScopeEntry[];
  }[];
  readonly count: number;
  readonly description: string;
  readonly items: readonly Item[];
  readonly renderTile: (item: Item) => ReactNode;
  /** Below the cards: a result line, Set aside. */
  readonly children?: ReactNode;
}

/**
 * Customize's band of recommended connectors: "Recommended by <organization>"
 * over the cards, in the grid every Customize band uses, with Show all past
 * the preview. All and MCP servers both draw it.
 */
export function RecommendedConnectorsBand<
  Item extends { readonly id: string },
>({
  domId,
  sectionId,
  owners,
  count,
  description,
  items,
  renderTile,
  children,
}: RecommendedConnectorsBandProps<Item>): JSX.Element {
  const owner = recommendedConnectorsOwner(owners);
  return (
    <CustomizeSection
      domId={domId}
      title={
        <>
          <Dot tone="attention" />
          <span className="truncate">
            Recommended by{' '}
            {owner.name !== null ? (
              <span className={REPLAY_MASK_CLASS}>{owner.name}</span>
            ) : owner.several ? (
              'your organizations'
            ) : (
              'your organization'
            )}
          </span>
        </>
      }
      count={count > 0 ? count : undefined}
      description={description}
    >
      {items.length > 0 && (
        <RecommendedConnectorsBandGrid
          sectionId={sectionId}
          items={items}
          renderTile={renderTile}
        />
      )}
      {children}
    </CustomizeSection>
  );
}

/**
 * The band's cards in Customize's grid, with Show all past the preview. Set
 * aside draws its cards with it too.
 */
export function RecommendedConnectorsBandGrid<
  Item extends { readonly id: string },
>({
  sectionId,
  items,
  renderTile,
}: Pick<
  RecommendedConnectorsBandProps<Item>,
  'sectionId' | 'items' | 'renderTile'
>): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  return (
    // What an organization recommends stays out of session replay: the
    // names are in the cards' text and in their buttons' labels.
    <div className={REPLAY_MASK_CLASS}>
      <CustomizeInstalledList
        sectionId={sectionId}
        entries={items}
        previewLimit={expanded ? undefined : CUSTOMIZE_INSTALLED_PREVIEW_LIMIT}
        onShowAll={(): void => setExpanded(true)}
        renderRow={renderTile}
      />
    </div>
  );
}

/**
 * "Set aside (n)": the connectors the member set aside with Not now, as the
 * same cards with Undo. All and MCP servers both draw it below their cards.
 */
export function RecommendedConnectorsSetAside<
  Item extends { readonly id: string },
>({
  sectionId,
  testId,
  items,
  renderTile,
}: Pick<
  RecommendedConnectorsBandProps<Item>,
  'sectionId' | 'items' | 'renderTile'
> & { readonly testId: string }): JSX.Element | null {
  if (items.length === 0) return null;
  return (
    <div className="pt-3">
      <Disclosure dataTestId={testId} label={`Set aside (${items.length})`}>
        <RecommendedConnectorsBandGrid
          sectionId={sectionId}
          items={items}
          renderTile={renderTile}
        />
      </Disclosure>
    </div>
  );
}
