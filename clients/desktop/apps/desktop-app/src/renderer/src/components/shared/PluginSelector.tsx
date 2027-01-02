import { Badge } from '@canopy/ui-shared/components';
import type {
  PluginDetails,
  PluginInfo,
} from '@canopy/execution-engine/types/plugins';
import {
  cursorLoadsPluginMemberKind,
  cursorPluginFacetProvider,
  type CursorLoadablePluginMemberKind,
} from '@canopy/desktop-shared/lib/cursor-capabilities';
import { missingPicks, NOT_FOUND_LABEL } from './missingPicks';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import {
  INHERITED_DEFAULT_BADGE_LABELS,
  mcpSelectionKey,
  mcpServerRowSurface,
  pluginSelectionKey,
  skillSelectionKey,
  toggledAccountSelection,
  UnavailableRemoveAction,
  withUnavailableRows,
} from '@canopy/ui-app/capability';
import { UNIFIED_ENTRY_SURFACE_LABELS } from '@canopy/ui-shared';
import type { SelectionTableCopy } from '@canopy/ui-shared/lib';
import { type JSX, useCallback, useEffect, useMemo, useState } from 'react';
import { useCollectionList } from '@/hooks/useCollectionList';
import {
  PROVIDER_CONNECTOR_SOURCE_ID,
  useUnifiedTableData,
  type UnifiedTableRow,
} from '@/hooks/useUnifiedTableData';
import { CollectionModal } from '../pages/CollectionsTab';
import { UnifiedTableDetailOverlays } from '../pages/UnifiedTableDetailOverlays';
import { useUnifiedTableDetailView } from '../pages/unifiedTableDetailView';
import { UnifiedChoiceList, UnifiedTable } from './UnifiedTable';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { accountMcpPinnedServerKey } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type { McpServerRef } from '@canopy/protocol/mcp-servers';
import {
  getUnsupportedReason,
  type PluginSelectorProviderScope,
} from './pluginSelectorScope';
import type { ProviderSupportScope } from './ProviderSupportIcons';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type { OrganizationLayerItem } from '@canopy/desktop-shared/lib/organization-capabilities';

export type { PluginSelectorProviderScope };

function cursorPreviewDetails(
  plugin: PluginInfo,
): Pick<PluginDetails, 'skills' | 'commands' | 'mcpServers'> | undefined {
  const provider = cursorPluginFacetProvider(plugin.facets);
  const facet = plugin.facets[provider]?.details;
  if (!facet) return undefined;
  const loads = (kind: CursorLoadablePluginMemberKind): boolean =>
    cursorLoadsPluginMemberKind(provider, kind);
  return {
    skills: loads('skills') ? facet.skills : [],
    mcpServers: loads('mcpServers') ? facet.mcpServers : [],
    commands: loads('commands') ? facet.commands : [],
  };
}

export interface PluginSelectorInheritedDefaults {
  project?: ChatTabPluginSelections;
  global?: ChatTabPluginSelections;
  organization?: ChatTabPluginSelections;
}

const PROVIDER_SCOPE_LABELS: Record<PluginSelectorProviderScope, string> = {
  claude: 'Claude',
  codex: 'Codex',
  ollama: 'Ollama',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
  copilot: 'GitHub Copilot',
  opencode: 'OpenCode',
  mixed: 'All supported providers',
};

interface PluginSelectorProps {
  selections: ChatTabPluginSelections;
  onChange: (selections: ChatTabPluginSelections) => void;
  selectionCopy?: SelectionTableCopy;
  providerScope?: PluginSelectorProviderScope;
  onSanitizedChange?: (selections: ChatTabPluginSelections) => void;
  lockedSkillRefs?: { sourceId: string; skillName: string }[];
  lockedSelections?: ChatTabPluginSelections;
  inheritedDefaults?: PluginSelectorInheritedDefaults;
  unavailable?: readonly CapabilityUnavailable[];
  notFoundRemoveLabel?: string;
  onMissingPicks?: (missing: ChatTabPluginSelections) => void;
  inset?: boolean;
  organizationItems?: readonly OrganizationLayerItem[];
  layout?: 'table' | 'list';
}

const NO_UNAVAILABLE: readonly CapabilityUnavailable[] = [];

function mcpRefKey(ref: Pick<McpServerRef, 'serverId' | 'configId'>): string {
  return mcpSelectionKey(
    accountMcpPinnedServerKey(ref.serverId) ?? ref.serverId,
    ref.configId,
  );
}

function pinnedRefsByKey(
  refs: readonly McpServerRef[] | undefined,
): Map<string, McpServerRef> {
  return new Map(
    (refs ?? []).flatMap((ref): [string, McpServerRef][] =>
      accountMcpPinnedServerKey(ref.serverId) !== undefined && !ref.owner
        ? [[mcpRefKey(ref), { serverId: ref.serverId, configId: ref.configId }]]
        : [],
    ),
  );
}

function selectionRowKeys(
  selections: ChatTabPluginSelections | undefined,
): string[] {
  if (!selections) return [];
  const normalized = normalizePluginSelections(selections);
  return [
    ...normalized.collectionIds,
    ...normalized.skillRefs.map((r) =>
      skillSelectionKey(r.sourceId, r.skillName),
    ),
    ...normalized.pluginRefs.map((r) =>
      pluginSelectionKey(r.marketplaceId, r.pluginName),
    ),
    ...(normalized.mcpServerRefs ?? []).map(mcpRefKey),
  ];
}

function withInheritedDefaultBadge(
  row: UnifiedTableRow,
  layer: keyof PluginSelectorInheritedDefaults | undefined,
): UnifiedTableRow {
  if (!layer) return row;
  return {
    ...row,
    badges: [
      ...(row.badges ?? []),
      { label: INHERITED_DEFAULT_BADGE_LABELS[layer], tone: 'neutral' },
    ],
  };
}

function buildSelections(
  collections: Set<string>,
  skills: Set<string>,
  plugins: Set<string>,
  mcpKeys: Set<string>,
  pins?: ReadonlyMap<string, McpServerRef>,
): ChatTabPluginSelections {
  return {
    collectionIds: Array.from(collections).sort(),
    skillRefs: Array.from(skills)
      .sort()
      .map((k) => {
        const lastSlash = k.lastIndexOf('/');
        return {
          sourceId: k.slice(0, lastSlash),
          skillName: k.slice(lastSlash + 1),
        };
      }),
    pluginRefs: Array.from(plugins)
      .sort()
      .map((k) => {
        const lastSlash = k.lastIndexOf('/');
        return {
          marketplaceId: k.slice(0, lastSlash),
          pluginName: k.slice(lastSlash + 1),
        };
      }),
    mcpServerRefs: Array.from(mcpKeys)
      .sort()
      .map((k) => {
        const pin = pins?.get(k);
        if (pin) return pin;
        const slash = k.indexOf('/');
        return {
          serverId: k.slice(0, slash),
          configId: k.slice(slash + 1),
        };
      }),
  };
}

function withMcpSurfaceBadge(row: UnifiedTableRow): UnifiedTableRow {
  if (
    row.kind !== 'mcp' ||
    row.rowOrigin !== 'catalog' ||
    row.sourceId === PROVIDER_CONNECTOR_SOURCE_ID ||
    !('configs' in row.original)
  )
    return row;
  return {
    ...row,
    badges: [
      ...(row.badges ?? []),
      {
        label: UNIFIED_ENTRY_SURFACE_LABELS[mcpServerRowSurface(row.original)],
        tone: 'neutral',
      },
    ],
  };
}

function unionSets(base: Set<string>, incoming: Set<string>): Set<string> {
  return new Set<string>([
    ...Array.from<string>(base),
    ...Array.from<string>(incoming),
  ]);
}

export function PluginSelector({
  selections,
  onChange,
  providerScope,
  onSanitizedChange,
  lockedSkillRefs,
  lockedSelections,
  inheritedDefaults,
  unavailable: reported = NO_UNAVAILABLE,
  notFoundRemoveLabel,
  onMissingPicks,
  inset = true,
  selectionCopy,
  organizationItems,
  layout = 'table',
}: PluginSelectorProps): JSX.Element {
  const effectiveScope: PluginSelectorProviderScope = providerScope ?? 'mixed';
  const inheritedLayerByKey = useMemo(
    () =>
      new Map<string, keyof PluginSelectorInheritedDefaults>([
        ...selectionRowKeys(inheritedDefaults?.global).map(
          (key): [string, keyof PluginSelectorInheritedDefaults] => [
            key,
            'global',
          ],
        ),
        ...selectionRowKeys(inheritedDefaults?.organization).map(
          (key): [string, keyof PluginSelectorInheritedDefaults] => [
            key,
            'organization',
          ],
        ),
        ...selectionRowKeys(inheritedDefaults?.project).map(
          (key): [string, keyof PluginSelectorInheritedDefaults] => [
            key,
            'project',
          ],
        ),
      ]),
    [
      inheritedDefaults?.global,
      inheritedDefaults?.organization,
      inheritedDefaults?.project,
    ],
  );
  const normalizedLocked = useMemo(
    () =>
      normalizePluginSelections(
        lockedSelections ?? {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
          mcpServerRefs: [],
        },
      ),
    [lockedSelections],
  );
  const lockedSkillKeys = useMemo(
    () =>
      new Set(
        [...(lockedSkillRefs ?? []), ...normalizedLocked.skillRefs].map(
          (r) => `${r.sourceId}/${r.skillName}`,
        ),
      ),
    [lockedSkillRefs, normalizedLocked.skillRefs],
  );
  const lockedSelectionKeys = useMemo(
    () =>
      new Set([
        ...normalizedLocked.collectionIds,
        ...Array.from(lockedSkillKeys),
        ...normalizedLocked.pluginRefs.map(
          (r) => `${r.marketplaceId}/${r.pluginName}`,
        ),
        ...(normalizedLocked.mcpServerRefs ?? []).map(mcpRefKey),
      ]),
    [lockedSkillKeys, normalizedLocked],
  );
  const lockedCollectionIds = useMemo(
    () => new Set(normalizedLocked.collectionIds),
    [normalizedLocked.collectionIds],
  );
  const lockedPluginKeys = useMemo(
    () =>
      new Set(
        normalizedLocked.pluginRefs.map(
          (ref) => `${ref.marketplaceId}/${ref.pluginName}`,
        ),
      ),
    [normalizedLocked.pluginRefs],
  );
  const lockedMcpKeys = useMemo(
    () => new Set((normalizedLocked.mcpServerRefs ?? []).map(mcpRefKey)),
    [normalizedLocked.mcpServerRefs],
  );
  const providerIconScope: ProviderSupportScope =
    effectiveScope === 'codex'
      ? 'codex'
      : effectiveScope === 'claude' || effectiveScope === 'ollama'
        ? 'claude'
        : 'mixed';

  const normalized = useMemo(
    () => normalizePluginSelections(selections),
    [selections],
  );
  const mcpPins = useMemo(
    () =>
      new Map([
        ...pinnedRefsByKey(normalizedLocked.mcpServerRefs),
        ...pinnedRefsByKey(normalized.mcpServerRefs),
      ]),
    [normalizedLocked.mcpServerRefs, normalized.mcpServerRefs],
  );
  const persistedKeys = useMemo(
    () =>
      new Set<string>([
        ...normalized.collectionIds,
        ...normalized.skillRefs.map((r) => `${r.sourceId}/${r.skillName}`),
        ...normalized.pluginRefs.map(
          (r) => `${r.marketplaceId}/${r.pluginName}`,
        ),
      ]),
    [normalized],
  );
  const [selectedCollectionIds, setSelectedCollectionIds] = useState<
    Set<string>
  >(() => new Set(normalized.collectionIds));
  const [selectedSkillKeys, setSelectedSkillKeys] = useState<Set<string>>(
    () =>
      new Set(normalized.skillRefs.map((r) => `${r.sourceId}/${r.skillName}`)),
  );
  const [selectedPluginKeys, setSelectedPluginKeys] = useState<Set<string>>(
    () =>
      new Set(
        normalized.pluginRefs.map((r) => `${r.marketplaceId}/${r.pluginName}`),
      ),
  );
  const [selectedMcpKeys, setSelectedMcpKeys] = useState<Set<string>>(
    () => new Set((normalized.mcpServerRefs ?? []).map(mcpRefKey)),
  );

  useEffect(() => {
    setSelectedCollectionIds(new Set(normalized.collectionIds));
    setSelectedSkillKeys(
      new Set(normalized.skillRefs.map((r) => `${r.sourceId}/${r.skillName}`)),
    );
    setSelectedPluginKeys(
      new Set(
        normalized.pluginRefs.map((r) => `${r.marketplaceId}/${r.pluginName}`),
      ),
    );
    setSelectedMcpKeys(
      new Set((normalized.mcpServerRefs ?? []).map(mcpRefKey)),
    );
  }, [normalized]);

  const [viewingCollectionId, setViewingCollectionId] = useState<string | null>(
    null,
  );
  const detailView = useUnifiedTableDetailView(setViewingCollectionId);
  const { closeDetails, viewingSkill, viewingPlugin, viewingMcpServerId } =
    detailView;

  useEffect(() => {
    const hasChildOverlay =
      viewingCollectionId != null ||
      viewingSkill != null ||
      viewingPlugin != null ||
      viewingMcpServerId != null;
    if (!hasChildOverlay) return;

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeDetails();
    }

    document.addEventListener('keydown', handleKeyDown, true);
    return (): void => {
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [
    viewingCollectionId,
    viewingSkill,
    viewingPlugin,
    viewingMcpServerId,
    closeDetails,
  ]);

  const { refresh: refreshCollections } = useCollectionList();

  const retainedDisabledKeys = useMemo(
    () =>
      new Set([
        ...Array.from(selectedPluginKeys, (key) => `plugin:${key}`),
        ...Array.from(selectedSkillKeys, (key) => `skill:${key}`),
        ...Array.from(selectedCollectionIds, (key) => `collection:${key}`),
        ...Array.from(selectedMcpKeys, (key) => `mcp:${key}`),
      ]),
    [
      selectedPluginKeys,
      selectedSkillKeys,
      selectedCollectionIds,
      selectedMcpKeys,
    ],
  );
  const { rows, listedKeys, sourceOptions, loading } = useUnifiedTableData({
    retainedDisabledKeys,
    includeCollections: true,
    includeMcp: true,
    includeProviderConnectors: true,
    collapseDuplicates: true,
    selectedKeys: selectedPluginKeys,
    ...(organizationItems ? { organizationItems } : {}),
  });
  const missing = useMemo(
    () => missingPicks(normalized, listedKeys, lockedSelectionKeys),
    [normalized, listedKeys, lockedSelectionKeys],
  );
  const unavailable = useMemo(
    () => [...reported, ...missing.unavailable],
    [missing, reported],
  );
  const unlistedPicks = missing.unlisted;
  const notFoundServers = missing.notFound;
  useEffect(() => {
    onMissingPicks?.(missing.selections);
  }, [missing, onMissingPicks]);
  const accountSiblingKeys = useMemo(() => {
    const byConnector = new Map<string, string[]>();
    for (const row of rows) {
      if (row.kind !== 'mcp' || row.rowOrigin !== 'catalog') continue;
      const connection =
        'accountConnection' in row.original
          ? row.original.accountConnection
          : undefined;
      if (connection === undefined) continue;
      byConnector.set(connection.serverKey, [
        ...(byConnector.get(connection.serverKey) ?? []),
        row.key,
      ]);
    }
    const siblings = new Map<string, readonly string[]>();
    for (const [serverKey, keys] of byConnector) {
      if (keys.length < 2) continue;
      const alias = `${serverKey}/default`;
      const group = keys.includes(alias) ? keys : [...keys, alias];
      for (const key of keys) siblings.set(key, group);
    }
    return siblings;
  }, [rows]);

  const providerScopedRows = useMemo<UnifiedTableRow[]>(() => {
    if (effectiveScope === 'mixed' && lockedSelectionKeys.size === 0) {
      return rows;
    }

    return rows.map((row) => {
      if (row.installedItemDisabled) return row;
      if (lockedSelectionKeys.has(row.key)) {
        return {
          ...row,
          toggleMode: 'locked',
          toggleReason: 'Required for this assistant and cannot be removed.',
        } satisfies UnifiedTableRow;
      }
      if (effectiveScope === 'mixed') return row;
      if (row.sourceId === PROVIDER_CONNECTOR_SOURCE_ID) {
        if (row.toggleMode !== 'locked') return row;
        if (effectiveScope === 'cursor') {
          return {
            ...row,
            toggleMode: 'disabled',
            toggleReason:
              'Linked on a provider account, so it is not available in Cursor chats.',
          } satisfies UnifiedTableRow;
        }
        const live =
          effectiveScope === 'codex'
            ? row.providerSupport?.codex === 'native'
            : row.providerSupport?.claude === 'native';
        if (live) return row;
        return {
          ...row,
          toggleMode: 'disabled',
          toggleReason: `Linked on your other provider account, so it is not available in this ${effectiveScope === 'codex' ? 'Codex' : 'Claude'} project.`,
        } satisfies UnifiedTableRow;
      }
      if (row.kind !== 'plugin') return row;
      const reason = getUnsupportedReason(row.providerSupport, effectiveScope);
      if (!reason) return row;
      return {
        ...row,
        toggleMode: 'unsupported',
        toggleReason: reason,
      } satisfies UnifiedTableRow;
    });
  }, [rows, effectiveScope, lockedSelectionKeys]);

  const unavailableProjection = useMemo(() => {
    const goneRow = (
      row: Pick<UnifiedTableRow, 'kind' | 'key' | 'name'>,
      label: string,
    ): UnifiedTableRow => ({
      rowOrigin: 'unavailable',
      ...row,
      description: '',
      source: '',
      sourceSubtitle: '',
      sourceIcon: 'none',
      lastUpdated: '',
      viewDisabled: true,
      toggleMode: 'unsupported',
      toggleReason: label,
      badges: [{ label, tone: 'warning' }],
    });
    const added = [
      ...unlistedPicks.map(({ label, ...row }) => goneRow(row, label)),
      ...notFoundServers.map(({ key, name }) =>
        goneRow({ kind: 'mcp', key, name }, NOT_FOUND_LABEL),
      ),
    ];
    if (unavailable.length === 0 && added.length === 0)
      return { rows: providerScopedRows, removableKeys: new Set<string>() };
    const selectedByKind = {
      skill: selectedSkillKeys,
      plugin: selectedPluginKeys,
      mcp: selectedMcpKeys,
    };
    const projected = withUnavailableRows(providerScopedRows, unavailable, {
      rowKey: (selection) => selection.key,
      isSelected: (selection) =>
        selectedByKind[selection.kind].has(selection.key),
      synthesize: (row): UnifiedTableRow => ({
        ...row,
        rowOrigin: 'unavailable',
        description: '',
        source: '',
        sourceSubtitle: '',
        sourceIcon: 'none',
        lastUpdated: '',
        viewDisabled: true,
      }),
    });
    return {
      rows: [...projected.rows, ...added],
      removableKeys: new Set([
        ...projected.removableKeys,
        ...added.map(({ key }) => key),
      ]),
    };
  }, [
    providerScopedRows,
    unavailable,
    unlistedPicks,
    notFoundServers,
    selectedSkillKeys,
    selectedPluginKeys,
    selectedMcpKeys,
  ]);
  const scopedRows = unavailableProjection.rows;

  const lockedRowKeys = useMemo(
    () =>
      new Set(
        scopedRows
          .filter((row) => row.toggleMode === 'locked')
          .map((row) => row.key),
      ),
    [scopedRows],
  );

  const selectedKeys = useMemo(
    () =>
      new Set([
        ...Array.from(lockedRowKeys),
        ...Array.from(selectedCollectionIds),
        ...Array.from(lockedCollectionIds),
        ...Array.from(selectedSkillKeys),
        ...Array.from(lockedSkillKeys),
        ...Array.from(selectedPluginKeys),
        ...Array.from(lockedPluginKeys),
        ...Array.from(selectedMcpKeys),
        ...Array.from(lockedMcpKeys),
      ]),
    [
      lockedRowKeys,
      selectedCollectionIds,
      lockedCollectionIds,
      selectedSkillKeys,
      lockedSkillKeys,
      selectedPluginKeys,
      lockedPluginKeys,
      selectedMcpKeys,
      lockedMcpKeys,
    ],
  );

  const buildSelectionsWithLocks = useCallback(
    (
      collections: Set<string>,
      skills: Set<string>,
      plugins: Set<string>,
      mcpKeys: Set<string>,
    ): ChatTabPluginSelections =>
      buildSelections(
        unionSets(collections, lockedCollectionIds),
        unionSets(skills, lockedSkillKeys),
        unionSets(plugins, lockedPluginKeys),
        unionSets(mcpKeys, lockedMcpKeys),
        mcpPins,
      ),
    [
      lockedCollectionIds,
      lockedSkillKeys,
      lockedPluginKeys,
      lockedMcpKeys,
      mcpPins,
    ],
  );

  const sanitizedSelections = useMemo(() => {
    if (effectiveScope === 'mixed') {
      return buildSelectionsWithLocks(
        selectedCollectionIds,
        selectedSkillKeys,
        selectedPluginKeys,
        selectedMcpKeys,
      );
    }

    const rowsByKey = new Map(scopedRows.map((row) => [row.key, row]));
    const goesOnlyWhenRemoved = unavailableProjection.removableKeys;
    const supportedOnly = (keys: Set<string>): Set<string> => {
      const allowed = new Set<string>();
      for (const key of Array.from(keys)) {
        if (
          rowsByKey.get(key)?.toggleMode === 'unsupported' &&
          !goesOnlyWhenRemoved.has(key) &&
          !(effectiveScope === 'cursor' && persistedKeys.has(key))
        )
          continue;
        allowed.add(key);
      }
      return allowed;
    };

    return buildSelectionsWithLocks(
      supportedOnly(selectedCollectionIds),
      supportedOnly(selectedSkillKeys),
      supportedOnly(selectedPluginKeys),
      selectedMcpKeys,
    );
  }, [
    effectiveScope,
    persistedKeys,
    scopedRows,
    unavailableProjection.removableKeys,
    selectedCollectionIds,
    selectedSkillKeys,
    selectedPluginKeys,
    selectedMcpKeys,
    buildSelectionsWithLocks,
  ]);

  useEffect(() => {
    onSanitizedChange?.(sanitizedSelections);
  }, [onSanitizedChange, sanitizedSelections]);

  const browserRows = useMemo(
    () =>
      scopedRows.map((scopedRow) => {
        const row = withInheritedDefaultBadge(
          scopedRow,
          inheritedLayerByKey.get(scopedRow.key),
        );
        if (row.kind === 'mcp') return withMcpSurfaceBadge(row);
        if (
          row.kind !== 'plugin' ||
          row.rowOrigin !== 'catalog' ||
          !('facets' in row.original)
        )
          return row;
        const plugin: PluginInfo = row.original;
        const details:
          | Pick<PluginDetails, 'skills' | 'commands' | 'mcpServers'>
          | null
          | undefined =
          effectiveScope === 'codex'
            ? (plugin.facets.codex?.details ??
              plugin.facets.codexCompatibility?.details)
            : effectiveScope === 'claude' || effectiveScope === 'ollama'
              ? plugin.facets.claude?.details
              : effectiveScope === 'cursor' || effectiveScope === 'copilot'
                ? cursorPreviewDetails(plugin)
                : plugin.details;
        const members = details
          ? [
              ...details.skills.map((skill) => ({
                name: skill.name,
                description: skill.description,
                kind: 'Skill',
              })),
              ...details.commands.map((command) => ({
                name: command.name,
                description: command.description,
                kind: 'Command',
              })),
              ...details.mcpServers.map((server) => ({
                name: server.name,
                description: 'Tools provided by this server',
                kind: 'MCP server',
              })),
            ]
          : [];
        return { ...row, members };
      }),
    [scopedRows, effectiveScope, inheritedLayerByKey],
  );

  function handleToggle(key: string): void {
    const row = scopedRows.find((r) => r.key === key);
    if (!row) return;
    if (row.toggleMode === 'locked' || row.toggleMode === 'disabled') return;

    if (row.kind === 'collection') {
      if (row.toggleMode === 'unsupported' && !selectedCollectionIds.has(key))
        return;
      const next = new Set(selectedCollectionIds);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      setSelectedCollectionIds(next);
      onChange(
        buildSelectionsWithLocks(
          next,
          selectedSkillKeys,
          selectedPluginKeys,
          selectedMcpKeys,
        ),
      );
    } else if (row.kind === 'skill') {
      if (row.toggleMode === 'unsupported' && !selectedSkillKeys.has(key))
        return;
      const next = new Set(selectedSkillKeys);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      setSelectedSkillKeys(next);
      onChange(
        buildSelectionsWithLocks(
          selectedCollectionIds,
          next,
          selectedPluginKeys,
          selectedMcpKeys,
        ),
      );
    } else if (row.kind === 'plugin') {
      const isUnsupported = row.toggleMode === 'unsupported';
      const alreadyChecked = selectedPluginKeys.has(key);
      if (isUnsupported && !alreadyChecked) {
        return;
      }
      const next = new Set(selectedPluginKeys);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      setSelectedPluginKeys(next);
      onChange(
        buildSelectionsWithLocks(
          selectedCollectionIds,
          selectedSkillKeys,
          next,
          selectedMcpKeys,
        ),
      );
    } else if (row.kind === 'mcp') {
      const next = toggledAccountSelection(
        selectedMcpKeys,
        key,
        accountSiblingKeys.get(key),
      );
      setSelectedMcpKeys(next);
      onChange(
        buildSelectionsWithLocks(
          selectedCollectionIds,
          selectedSkillKeys,
          selectedPluginKeys,
          next,
        ),
      );
    }
  }

  const { removableKeys } = unavailableProjection;
  const notFoundKeys = new Set(notFoundServers.map(({ key }) => key));
  const tableRows =
    removableKeys.size === 0
      ? browserRows
      : browserRows.map((row) =>
          removableKeys.has(row.key) && selectedKeys.has(row.key)
            ? {
                ...row,
                rowAction: (
                  <UnavailableRemoveAction
                    name={row.name}
                    {...(notFoundKeys.has(row.key) &&
                      notFoundRemoveLabel !== undefined && {
                        label: notFoundRemoveLabel,
                      })}
                    onRemove={(): void => handleToggle(row.key)}
                  />
                ),
              }
            : row,
        );

  return (
    <>
      <div
        className={`flex flex-1 flex-col min-h-0${inset ? ' px-6 py-3' : ''}`}
      >
        {layout === 'list' ? (
          <UnifiedChoiceList
            rows={browserRows}
            selectedKeys={selectedKeys}
            onToggle={handleToggle}
            loading={loading}
            autoFocusSearch
            selectionCopy={selectionCopy}
          />
        ) : (
          <UnifiedTable
            rows={tableRows}
            sourceOptions={sourceOptions}
            selectedKeys={selectedKeys}
            onToggle={handleToggle}
            onView={detailView.openRowDetails}
            showCollectionKind={true}
            loading={loading}
            providerIconScope={providerIconScope}
            autoFocusSearch
            actionsWidth={notFoundKeys.size > 0 ? '11rem' : undefined}
            selectionCopy={selectionCopy}
            toolbarTrailing={
              <Badge
                tone="neutral"
                data-testid="plugin-selector-scope"
                title={`Provider scope: ${PROVIDER_SCOPE_LABELS[effectiveScope]}`}
              >
                <span className="sr-only">Provider scope: </span>
                {PROVIDER_SCOPE_LABELS[effectiveScope]}
              </Badge>
            }
          />
        )}
      </div>

      {viewingCollectionId && (
        <CollectionModal
          collectionId={viewingCollectionId}
          onClose={() => setViewingCollectionId(null)}
          onSaved={async () => {
            await refreshCollections();
            if (viewingCollectionId != null) {
              const next = new Set(selectedCollectionIds);
              next.delete(viewingCollectionId);
              setSelectedCollectionIds(next);
              onChange(
                buildSelections(
                  next,
                  selectedSkillKeys,
                  selectedPluginKeys,
                  selectedMcpKeys,
                  mcpPins,
                ),
              );
            }
            setViewingCollectionId(null);
          }}
        />
      )}

      <UnifiedTableDetailOverlays details={detailView} />
    </>
  );
}
