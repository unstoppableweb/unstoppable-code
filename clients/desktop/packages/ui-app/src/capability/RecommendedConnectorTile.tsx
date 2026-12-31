import { useState, type ComponentType, type JSX, type ReactNode } from 'react';
import type { RecommendedConnectorScopeEntry } from '@canopy/protocol/canopy-core';
import {
  CustomizeInstalledList,
  CustomizeInstalledRow,
  type CustomizeRowMenuItem,
  type CustomizeRowSplitAction,
  CustomizeSection,
  Disclosure,
  Dot,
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

export interface RecommendedConnectorEntry {
  readonly value: UnifiedPluginEntry;
  readonly open: () => void;
  readonly href?: string;
}

export type RecommendedConnectorEntryFor = (
  serverKey: string,
) => RecommendedConnectorEntry | undefined;

function ScopeLine({
  scopes,
}: {
  readonly scopes: readonly RecommendedConnectorScopeEntry[];
}): JSX.Element {
  const nameOf = (scope: RecommendedConnectorScopeEntry): string =>
    typeof scope.organizationName === 'string'
      ? scope.organizationName
      : 'your organization';
  const names = [...new Set(scopes.map(nameOf))];
  const [only] = names;
  return (
    <Tooltip
      label={
        <span className={`flex flex-col ${REPLAY_BLOCK_CLASS}`}>
          {scopes.map((scope) => (
            <span key={recommendedScopeKey(scope)}>
              {`Recommended by ${nameOf(scope)} for ${
                scope.kind === 'project' ? scope.projectName : 'all projects'
              }`}
            </span>
          ))}
        </span>
      }
      clamp={false}
      allowShrink
      className="pointer-events-auto"
    >
      {names.length === 1 && only !== undefined ? (
        <span className={`min-w-0 truncate ${REPLAY_MASK_CLASS}`}>{only}</span>
      ) : (
        <span className="min-w-0 truncate">{`${names.length} organizations`}</span>
      )}
    </Tooltip>
  );
}

export interface RecommendedConnectorTileProps {
  readonly sectionId: string;
  readonly serverKey: string;
  readonly name: string;
  readonly logoUrl?: string | null;
  readonly desktopOnly: boolean;
  readonly scopes: readonly RecommendedConnectorScopeEntry[];
  readonly status?: ReactNode;
  readonly action: CustomizeRowSplitAction;
  readonly menuItems: readonly CustomizeRowMenuItem[];
  readonly entry?: RecommendedConnectorEntry;
  readonly McpServerLogoComponent?: ComponentType<McpServerLogoProps>;
  readonly menuTestId: string;
}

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
  menuTestId,
}: RecommendedConnectorTileProps): JSX.Element {
  const rowId = `${sectionId}:${serverKey}`;
  const surface = entry?.value.surface ?? (desktopOnly ? 'desktop' : undefined);
  const value: UnifiedPluginEntry = {
    kind: 'app',
    origin: 'curated',
    description: '',
    categories: [],
    components: { skills: 0, mcpServers: 1, commands: 0, agents: 0 },
    providerSupport: { claude: true, codex: true },
    state: 'available',
    recommended: false,
    ref: { type: 'curated-mcp', key: serverKey },
    ...(logoUrl ? { logoUrl } : {}),
    ...entry?.value,
    ...(surface ? { surface } : {}),
    id: rowId,
    name,
  };
  return (
    <CustomizeInstalledRow
      entry={value}
      sectionId={sectionId}
      discovery
      onSelect={entry ? entry.open : undefined}
      href={entry?.href}
      lineTwo={<ScopeLine scopes={scopes} />}
      lineThree={status}
      splitAction={action}
      menuItems={menuItems}
      menuTestId={menuTestId}
      McpServerLogoComponent={McpServerLogoComponent}
    />
  );
}

export interface RecommendedConnectorsBandProps<
  Item extends { readonly id: string },
> {
  readonly domId: string;
  readonly sectionId: string;
  readonly owners: readonly {
    readonly scopes: readonly RecommendedConnectorScopeEntry[];
  }[];
  readonly count: number;
  readonly description: string;
  readonly items: readonly Item[];
  readonly renderTile: (item: Item) => ReactNode;
  readonly children?: ReactNode;
}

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
