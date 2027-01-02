import { flattenMcpServerRows } from '@canopy/desktop-shared/lib/mcp-server-rows';
import { useMemo, useRef, type ReactNode } from 'react';
import { parseGitHubRepo } from '@/lib/format';
import { listedPickKeys, type ListedPickKeys } from '@/lib/listedPickKeys';
import { useSkillList } from './useSkillList';
import { useMarketplaceList } from './useMarketplaceList';
import { useCollectionList } from './useCollectionList';
import { useMcpServerList } from './useMcpServerList';
import { useCuratedMcpServers } from './useCuratedMcpServers';
import { useProviderConnectors } from './useProviderConnectors';
import type { InstalledSkillInfo } from '@canopy/desktop-shared/types/skills';
import type { OrganizationLayerItem } from '@canopy/desktop-shared/lib/organization-capabilities';

const ORGANIZATION_SKILL_SOURCE_LABEL = 'Organization';
import type {
  MarketplaceInfo,
  PluginInfo,
  PluginProviderSupport,
} from '@canopy/execution-engine/types/plugins';
import { isCuratedPluginMarketplaceId } from '@canopy/protocol/plugins';
import type { CollectionIndexEntry } from '@canopy/desktop-shared/types/collections';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import type {
  ProviderConnectorListResult,
  ProviderConnectorRow,
} from '@canopy/execution-engine/types/mcp-servers';
import { buildProviderConnectorRows } from '../components/mcp/providerConnectorRows';
import {
  advertisesProviderConnector,
  capabilityReach,
  collapseByCoverage,
  OVERLAPPING_MARKETPLACE_IDS,
  pluginPackageKey,
  supersededByConnector,
  type ConnectorOwnership,
} from '../lib/unifiedPluginEntries';
import type { McpServerIndexEntry } from '@canopy/execution-engine/types/mcp-servers';
import {
  computePluginShareableRef,
  equivalentShareablePluginRefKeys,
  normalizeGitHubRepoRef,
  pluginShareableRefKeys,
  type PluginShareKeys,
  type ShareablePluginRef,
} from '@canopy/execution-engine/plugin-refs';
import { brandText } from '@/lib/brand';
import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import { installedSelectionIsDisabled } from '@canopy/ui-shared';
import { INSTALLED_ITEM_STATUS_COPY } from '@canopy/ui-shared/lib';
import { verifiedOfficialMarketplaceProvider } from '@canopy/ui-shared/lib/unified-plugin-entry';
import { useDesktopInstalledItemStatuses } from './useDesktopInstalledItemStatuses';

export { computePluginShareableRef };

export function rowShareKeys(
  row: UnifiedTableRow,
): PluginShareKeys | undefined {
  if (row.shareableRefKeys !== undefined) return row.shareableRefKeys;
  if (row.shareableRef === undefined) return undefined;
  const keys = equivalentShareablePluginRefKeys(row.shareableRef);
  return { listed: keys, all: keys };
}

export type SourceIconKind =
  | 'repo'
  | 'marketplace'
  | 'claude'
  | 'codex'
  | 'mixed'
  | 'app'
  | 'none';

export type UnifiedTableRowOrigin =
  | 'catalog'
  | 'pipeline-derived'
  | 'unavailable';

export type UnifiedTableBadgeTone = 'neutral' | 'info' | 'warning' | 'danger';

export interface UnifiedTableBadge {
  label: string;
  tone: UnifiedTableBadgeTone;
}

export type UnifiedTableToggleMode =
  | 'normal'
  | 'locked'
  | 'disabled'
  | 'unsupported';

export interface UnifiedTableRowBase {
  installedItemRef?: InstalledItemRef;
  installedItemDisabled?: boolean;
  kind: 'skill' | 'plugin' | 'collection' | 'mcp';
  key: string;
  name: string;
  description: string;
  logoUrl?: string;
  curatedKey?: string;
  source: string;
  sourceId?: string;
  excludeFromSelectionCount?: boolean;
  marketplaceId?: string;
  sourceSubtitle: string;
  sourceIcon: SourceIconKind;
  lastUpdated: string;
  badges?: UnifiedTableBadge[];
  members?: { name: string; description: string; kind: string }[];
  toggleMode?: UnifiedTableToggleMode;
  toggleReason?: string;
  rowAction?: ReactNode;
  shareableRef?: ShareablePluginRef;
  shareableRefKeys?: PluginShareKeys;
  providerSupport?: PluginProviderSupport;
  packageKey?: string;
  codexCompatDisabled?: boolean;
}

export interface UnifiedTableCatalogRow extends UnifiedTableRowBase {
  rowOrigin: 'catalog';
  original:
    | InstalledSkillInfo
    | PluginInfo
    | CollectionIndexEntry
    | McpServerIndexEntry
    | CuratedMcpServerEntry;
  viewDisabled?: boolean;
}

export interface UnifiedTablePipelineDerivedRow extends UnifiedTableRowBase {
  rowOrigin: 'pipeline-derived';
  original?: never;
  viewDisabled: true;
}

export interface UnifiedTableUnavailableRow extends UnifiedTableRowBase {
  rowOrigin: 'unavailable';
  original?: never;
  viewDisabled: true;
}

export type UnifiedTableRow =
  | UnifiedTableCatalogRow
  | UnifiedTablePipelineDerivedRow
  | UnifiedTableUnavailableRow;

export interface SourceOption {
  value: string;
  label: string;
  subtitle?: string;
  icon: 'repo' | 'marketplace' | 'claude' | 'codex' | 'mixed' | 'app';
}

export interface UseUnifiedTableDataOptions {
  includeDisabled?: boolean;
  retainedDisabledKeys?: ReadonlySet<string>;
  includeCollections: boolean;
  includeMcp: boolean;
  includeProviderConnectors?: boolean;
  collapseDuplicates?: boolean;
  selectedKeys?: ReadonlySet<string>;
  organizationItems?: readonly OrganizationLayerItem[];
}

export interface UseUnifiedTableDataReturn {
  rows: UnifiedTableRow[];
  listedKeys: ListedPickKeys;
  sourceOptions: SourceOption[];
  loading: boolean;
}

function computeSkillShareableRef(
  skill: InstalledSkillInfo,
): ShareablePluginRef | undefined {
  const source = skill.shareableSource;
  if (!source) {
    return undefined;
  }

  const trimmedName = skill.name.trim();
  if (trimmedName.length === 0) {
    return undefined;
  }

  if (source.type === 'builtin') {
    return {
      type: 'skill',
      source: { type: 'builtin', id: 'app' },
      skill_name: trimmedName,
    };
  }

  try {
    const repo = normalizeGitHubRepoRef(source.repo);
    return {
      type: 'skill',
      source: { type: 'github', repo },
      skill_name: trimmedName,
    };
  } catch {
    return undefined;
  }
}

export function formatMarketplaceSourceLabel(
  sourceType: string,
  sourceUrl: string,
): string {
  if (sourceType === 'builtin') {
    return `${brandText.appName} (built-in)`;
  }
  if (sourceType === 'github') {
    const repo = parseGitHubRepo(sourceUrl);
    if (repo) {
      const [owner, name] = repo.split('/');
      return `github:${owner}:${name}`;
    }
  }
  if (sourceType === 'codex') {
    return sourceUrl || 'Codex';
  }
  return sourceUrl;
}

export const PROVIDER_CONNECTOR_SOURCE_ID = 'provider-account';
export function collapseDuplicatePluginRows(
  rows: readonly UnifiedTableRow[],
  selectedKeys: ReadonlySet<string> = new Set(),
): UnifiedTableRow[] {
  return collapseByCoverage(rows, {
    groupKey: (row) =>
      row.kind === 'plugin' &&
      row.marketplaceId !== undefined &&
      row.providerSupport !== undefined &&
      OVERLAPPING_MARKETPLACE_IDS.has(row.marketplaceId)
        ? JSON.stringify([row.name.toLowerCase(), row.packageKey ?? null])
        : null,
    reach: (row) =>
      row.providerSupport
        ? capabilityReach(row.providerSupport)
        : { claude: false, codex: false },
    pinned: (row) => selectedKeys.has(row.key),
  });
}

export function pickerPluginPackageKey(
  marketplace: Pick<MarketplaceInfo, 'id' | 'sourceUrl' | 'sourceType'>,
  plugin: PluginInfo,
): string | undefined {
  const source = pluginPackageKey(plugin);
  if (source !== undefined) return source;
  const official = verifiedOfficialMarketplaceProvider(marketplace);
  return official === undefined ? undefined : `official:${official}`;
}

export function buildProviderConnectorSourceOptions(
  curatedMcpServers: readonly CuratedMcpServerEntry[],
): SourceOption[] {
  const advertised = curatedMcpServers.some(advertisesProviderConnector);
  return advertised
    ? [
        {
          value: PROVIDER_CONNECTOR_SOURCE_ID,
          label: 'Provider account',
          icon: 'app',
        },
      ]
    : [];
}

function describeConnectorState(row: ProviderConnectorRow): {
  providers: string;
  connectedProviders: readonly string[];
  linked: boolean;
  subtitle: string;
} {
  const linked = row.providers.some((provider) => provider.connected);
  const named = linked
    ? row.providers.filter((provider) => provider.connected)
    : row.providers;
  const providers = named
    .map((provider) => (provider.provider === 'claude' ? 'Claude' : 'Codex'))
    .join(' or ');
  const pending = !linked && row.providers.some((provider) => provider.pending);
  const unreadable =
    !linked &&
    !pending &&
    row.providers.some((provider) => provider.unavailable !== undefined);
  const subtitle = pending
    ? 'Checking…'
    : unreadable
      ? 'Couldn’t check your account'
      : linked
        ? 'Linked'
        : 'Link it there to use it here';
  return {
    providers,
    connectedProviders: row.providers
      .filter((provider) => provider.connected)
      .map((provider) => provider.provider),
    linked,
    subtitle,
  };
}

export function buildProviderConnectorRowsForPicker(
  curatedMcpServers: readonly CuratedMcpServerEntry[],
  results: readonly ProviderConnectorListResult[] | undefined,
): UnifiedTableCatalogRow[] {
  const rows = buildProviderConnectorRows(results ?? [], [
    ...curatedMcpServers,
  ]);
  const picked: UnifiedTableCatalogRow[] = [];
  for (const row of rows) {
    const entry = row.curatedKey
      ? curatedMcpServers.find((candidate) => candidate.key === row.curatedKey)
      : undefined;
    if (!entry || !advertisesProviderConnector(entry)) continue;
    if (row.providers.length === 0) continue;
    const state = describeConnectorState(row);
    const { providers, linked } = state;
    picked.push({
      kind: 'mcp',
      key: `provider-connector:${entry.key}`,
      name: entry.name,
      description: entry.shortDescription,
      ...(entry.logoUrl ? { logoUrl: entry.logoUrl } : {}),
      curatedKey: entry.key,
      source: `${providers} account`,
      sourceId: PROVIDER_CONNECTOR_SOURCE_ID,
      sourceSubtitle: state.subtitle,
      sourceIcon: 'none',
      lastUpdated: entry.updatedAt,
      toggleMode: linked ? 'locked' : 'disabled',
      providerSupport: {
        claude: state.connectedProviders.includes('claude') ? 'native' : 'none',
        codex: state.connectedProviders.includes('codex') ? 'native' : 'none',
      },
      excludeFromSelectionCount: true,
      toggleReason: linked
        ? `Managed on your ${providers} account, so it is available in every chat on that provider and cannot be selected per project.`
        : `Managed on your ${providers} account. Link it there and it becomes available in every chat on that provider.`,
      rowOrigin: 'catalog',
      viewDisabled: true,
      original: entry,
    });
  }
  return picked;
}

export function buildMcpRows(
  mcpServers: McpServerIndexEntry[],
): UnifiedTableCatalogRow[] {
  const rows: UnifiedTableCatalogRow[] = [];
  const flattened = flattenMcpServerRows(mcpServers);
  const accountsPerKey = new Map<string, number>();
  for (const s of flattened)
    if (s.scope === 'account')
      accountsPerKey.set(s.id, (accountsPerKey.get(s.id) ?? 0) + 1);
  for (const s of flattened) {
    const enabledConfigs = s.configs.filter((c) => c.enabled);
    const singleConfig = enabledConfigs.length <= 1;
    const namesAccount =
      s.scope === 'account' && (accountsPerKey.get(s.id) ?? 0) > 1;
    for (const c of enabledConfigs) {
      rows.push({
        rowOrigin: 'catalog',
        kind: 'mcp',
        key: `${s.id}/${c.id}`,
        installedItemRef: {
          kind: 'mcp-config',
          serverId: s.id,
          configId: c.id,
        },
        name: singleConfig && !namesAccount ? s.name : `${s.name} — ${c.name}`,
        description: s.description,
        source: s.type === 'command' ? 'CLI' : 'HTTP',
        sourceSubtitle: '',
        sourceIcon: 'none',
        logoUrl: s.logoUrl,
        curatedKey: s.curatedKey,
        lastUpdated: s.updatedAt,
        original: s,
      });
    }
  }
  return rows;
}

export function useUnifiedTableData(
  options: UseUnifiedTableDataOptions,
): UseUnifiedTableDataReturn {
  const installedStatus = useDesktopInstalledItemStatuses(
    !options.includeDisabled,
  );
  const { skills, loading: skillsLoading, error: skillsError } = useSkillList();
  const {
    cache,
    loading: marketplaceLoading,
    error: marketplaceError,
  } = useMarketplaceList();
  const {
    collections,
    loading: collectionsLoading,
    error: collectionsError,
  } = useCollectionList();
  const {
    servers: mcpServers,
    loading: mcpLoading,
    error: mcpError,
    accountConnectionsUnavailableReason,
  } = useMcpServerList();
  const wantsConnectors = options.includeProviderConnectors === true;
  const { entries: curatedMcpServers, loading: curatedLoading } =
    useCuratedMcpServers({ enabled: wantsConnectors });
  const advertisesConnector =
    wantsConnectors && curatedMcpServers.some(advertisesProviderConnector);
  const { results: connectorResults, loading: connectorsLoading } =
    useProviderConnectors({ enabled: advertisesConnector });

  const builtRows = useMemo(() => {
    const result: UnifiedTableRow[] = [];

    for (const s of skills) {
      const sourceLabel = s.builtIn
        ? `${brandText.appName} (built-in)`
        : s.custom
          ? `${brandText.appName} (custom)`
          : s.sourceId;
      const sourceIcon = s.builtIn || s.custom ? 'app' : 'repo';
      result.push({
        rowOrigin: 'catalog',
        kind: 'skill',
        installedItemRef: {
          kind: 'skill',
          sourceId: s.sourceId,
          skillName: s.name,
        },
        key: `${s.sourceId}/${s.name}`,
        name: s.name,
        description: s.description,
        source: sourceLabel,
        sourceSubtitle: '',
        sourceIcon,
        lastUpdated: s.updatedAt,
        original: s,
        shareableRef: computeSkillShareableRef(s),
      });
    }

    const listedSkillKeys = new Set(
      result.flatMap((row) => (row.kind === 'skill' ? [row.key] : [])),
    );
    for (const item of options.organizationItems ?? []) {
      if (item.ref.kind !== 'skill') continue;
      const key = `${item.ref.sourceId}/${item.ref.skillName}`;
      if (listedSkillKeys.has(key)) continue;
      listedSkillKeys.add(key);
      const skill: InstalledSkillInfo = {
        name: item.ref.skillName,
        sourceId: item.ref.sourceId,
        description: '',
        source: ORGANIZATION_SKILL_SOURCE_LABEL,
        installedAt: '',
        updatedAt: '',
        updateAvailable: false,
      };
      result.push({
        rowOrigin: 'catalog',
        kind: 'skill',
        installedItemRef: {
          kind: 'skill',
          sourceId: item.ref.sourceId,
          skillName: item.ref.skillName,
        },
        key,
        name: item.name,
        description: '',
        source: ORGANIZATION_SKILL_SOURCE_LABEL,
        sourceSubtitle: '',
        sourceIcon: 'none',
        lastUpdated: '',
        viewDisabled: true,
        original: skill,
      });
    }

    if (cache?.marketplaces) {
      for (const m of cache.marketplaces) {
        const sourceLabel = formatMarketplaceSourceLabel(
          m.sourceType,
          m.sourceUrl,
        );
        for (const p of m.plugins) {
          const providerSupport = p.providerSupport;
          result.push({
            rowOrigin: 'catalog',
            kind: 'plugin',
            installedItemRef: {
              kind: 'plugin',
              marketplaceId: m.id,
              pluginName: p.name,
            },
            key: `${p.marketplaceId}/${p.name}`,
            name: p.name,
            description: p.description ?? '',
            marketplaceId: p.marketplaceId,
            source: sourceLabel,
            sourceSubtitle: m.name,
            sourceIcon:
              m.builtIn || m.sourceType === 'codex' ? 'app' : 'marketplace',
            lastUpdated: p.cachedAt ?? m.lastUpdated ?? '',
            original: p,
            shareableRef: computePluginShareableRef(p, m),
            shareableRefKeys: pluginShareableRefKeys(p, m),
            providerSupport,
            packageKey: pickerPluginPackageKey(m, p),
            codexCompatDisabled: p.codexCompatDisabled,
          });
        }
      }
    }

    if (options.includeCollections) {
      for (const c of collections) {
        result.push({
          rowOrigin: 'catalog',
          kind: 'collection',
          installedItemRef: { kind: 'collection', collectionId: c.id },
          key: c.id,
          name: c.name,
          description: c.description,
          source: '',
          sourceSubtitle: '',
          sourceIcon: 'none',
          lastUpdated: c.updatedAt,
          original: c,
        });
      }
    }

    if (options.includeMcp) {
      result.push(...buildMcpRows(mcpServers));
      if (options.includeProviderConnectors === true) {
        const connectorRows = buildProviderConnectorRowsForPicker(
          curatedMcpServers,
          connectorResults,
        );
        result.push(...connectorRows);
      }
    }

    return result;
  }, [
    skills,
    options.organizationItems,
    cache,
    collections,
    options.includeCollections,
    options.includeProviderConnectors,
    mcpServers,
    curatedMcpServers,
    connectorResults,
    options.includeMcp,
  ]);

  const skillsListed = !skillsLoading && skillsError === null;
  const pluginsListed =
    !marketplaceLoading && marketplaceError === null && cache !== null;
  const collectionsListed =
    options.includeCollections &&
    !collectionsLoading &&
    collectionsError === null;
  const mcpRead = options.includeMcp && !mcpLoading && mcpError === null;
  const mcpListed =
    mcpRead && accountConnectionsUnavailableReason === undefined;
  const statusLoading =
    !options.includeDisabled && installedStatus.state.kind === 'loading';
  const organizationItems = options.organizationItems;
  const listedKeys = useMemo(
    (): ListedPickKeys =>
      statusLoading
        ? {}
        : listedPickKeys({
            ...(skillsListed && {
              skills: [
                ...skills,
                ...(organizationItems ?? []).flatMap(({ ref }) =>
                  ref.kind === 'skill'
                    ? [{ sourceId: ref.sourceId, name: ref.skillName }]
                    : [],
                ),
              ],
            }),
            ...(pluginsListed && { marketplaces: cache.marketplaces }),
            ...(collectionsListed && { collections }),
            ...(mcpRead && { servers: mcpServers }),
            accountsRead: mcpListed === true,
          }),
    [
      cache,
      collections,
      collectionsListed,
      mcpListed,
      mcpRead,
      mcpServers,
      organizationItems,
      pluginsListed,
      skills,
      skillsListed,
      statusLoading,
    ],
  );

  const previousCollapsed = useRef<UnifiedTableRow[] | null>(null);
  const sameRowsOrPrevious = (next: UnifiedTableRow[]): UnifiedTableRow[] => {
    const previous = previousCollapsed.current;
    if (
      previous &&
      previous.length === next.length &&
      previous.every((row, index) => row === next[index])
    ) {
      return previous;
    }
    previousCollapsed.current = next;
    return next;
  };
  const rows = useMemo(() => {
    const connectorRows = builtRows.filter(
      (row) => row.sourceId === PROVIDER_CONNECTOR_SOURCE_ID,
    );
    const deduped =
      connectorRows.length === 0
        ? builtRows
        : ((): UnifiedTableRow[] => {
            const ownership: ConnectorOwnership = {
              names: new Set(
                connectorRows.map((row) => row.name.toLowerCase()),
              ),
              keys: new Set(
                connectorRows.flatMap((row) =>
                  row.curatedKey !== undefined ? [row.curatedKey] : [],
                ),
              ),
            };
            return builtRows.filter(
              (row) =>
                row.kind !== 'plugin' ||
                options.selectedKeys?.has(row.key) === true ||
                (row.marketplaceId !== undefined &&
                  isCuratedPluginMarketplaceId(row.marketplaceId)) ||
                !supersededByConnector(row, ownership),
            );
          })();
    const statusState = installedStatus.state;
    const eligible =
      options.includeDisabled || statusState.kind === 'unsupported'
        ? deduped
        : statusState.kind === 'loading'
          ? []
          : statusState.kind === 'error'
            ? deduped.map((row): UnifiedTableRow => ({
                ...row,
                badges: [
                  ...(row.badges ?? []),
                  { label: 'Status unavailable', tone: 'warning' },
                ],
              }))
            : deduped.flatMap((row): UnifiedTableRow[] => {
                if (
                  !row.installedItemRef ||
                  !installedSelectionIsDisabled(
                    statusState.snapshot,
                    row.installedItemRef,
                  )
                )
                  return [row];
                return options.retainedDisabledKeys?.has(
                  `${row.kind}:${row.key}`,
                )
                  ? [
                      {
                        ...row,
                        installedItemDisabled: true,
                        toggleMode: 'unsupported',
                        toggleReason:
                          INSTALLED_ITEM_STATUS_COPY.disabled.description,
                        badges: [
                          ...(row.badges ?? []),
                          {
                            label: INSTALLED_ITEM_STATUS_COPY.disabled.label,
                            tone: 'neutral',
                          },
                        ],
                      },
                    ]
                  : [];
              });
    if (!options.collapseDuplicates) return sameRowsOrPrevious(eligible);
    const collapsed = collapseDuplicatePluginRows(
      eligible,
      options.selectedKeys,
    );
    return sameRowsOrPrevious(collapsed);
  }, [
    builtRows,
    options.collapseDuplicates,
    options.selectedKeys,
    options.includeDisabled,
    options.retainedDisabledKeys,
    installedStatus.state,
  ]);

  const sourceOptions = useMemo(() => {
    const seen = new Set<string>();
    const opts: SourceOption[] = [];

    if (wantsConnectors) {
      for (const option of buildProviderConnectorSourceOptions(
        curatedMcpServers,
      )) {
        seen.add(option.value);
        opts.push(option);
      }
    }

    for (const s of skills) {
      const sourceValue = s.builtIn
        ? `${brandText.appName} (built-in)`
        : s.custom
          ? `${brandText.appName} (custom)`
          : s.sourceId;
      if (!seen.has(sourceValue)) {
        seen.add(sourceValue);
        opts.push({
          value: sourceValue,
          label: sourceValue,
          icon: s.builtIn || s.custom ? 'app' : 'repo',
        });
      }
    }

    if (cache?.marketplaces) {
      for (const m of cache.marketplaces) {
        const sourceLabel = formatMarketplaceSourceLabel(
          m.sourceType,
          m.sourceUrl,
        );
        if (!seen.has(sourceLabel)) {
          seen.add(sourceLabel);
          opts.push({
            value: sourceLabel,
            label: sourceLabel,
            subtitle: m.name,
            icon: m.builtIn || m.sourceType === 'codex' ? 'app' : 'marketplace',
          });
        }
      }
    }

    opts.sort((a, b) => a.label.localeCompare(b.label));
    return opts;
  }, [skills, cache, wantsConnectors, curatedMcpServers]);

  const loading =
    statusLoading ||
    skillsLoading ||
    marketplaceLoading ||
    (options.includeMcp && mcpLoading) ||
    (wantsConnectors && (curatedLoading || connectorsLoading)) ||
    (options.includeCollections && collectionsLoading);

  return { rows, listedKeys, sourceOptions, loading };
}
