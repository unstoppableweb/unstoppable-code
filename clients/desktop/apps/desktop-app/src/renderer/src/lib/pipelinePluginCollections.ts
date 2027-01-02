import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import { WORKFLOW_ITEM_LABEL } from '@canopy/ui-shared/lib/workflow-labels';
import type {
  PipelineInfo,
  PipelinePluginCollectionPreference,
  PipelinePluginDefaultPreviewItem,
  PipelinePreferenceLocator,
} from '@canopy/execution-engine/types/pipeline';
import type {
  UnifiedTableBadge,
  UnifiedTablePipelineDerivedRow,
  UnifiedTableRow,
} from '../hooks/useUnifiedTableData';

export function derivePipelinePreferenceLocator(
  info: PipelineInfo,
): PipelinePreferenceLocator {
  if (info.source === 'project' && info.filePath) {
    return { type: 'file', value: info.filePath };
  }
  if (info.source === 'shared' && info.serverId && info.remoteId) {
    return {
      type: 'shared',
      value: `${info.serverId}:${info.remoteId}`,
    };
  }
  if (info.source === 'curated') {
    return {
      type: 'stored',
      source: 'curated',
      value: info.id,
      ...(info.curatedContentHash
        ? { contentHash: info.curatedContentHash }
        : {}),
    };
  }
  if (info.source === 'bundled' || info.source === 'user') {
    return { type: 'stored', source: info.source, value: info.id };
  }
  return { type: 'file', value: info.id };
}

export function createEmptyCollectionPreference(): PipelinePluginCollectionPreference {
  return {
    disabledDefaultKeys: [],
    extraSelections: {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [],
    },
  };
}

export function ensureCollectionPreference(
  preferences: Record<string, PipelinePluginCollectionPreference>,
  collectionId: string,
): PipelinePluginCollectionPreference {
  return preferences[collectionId] ?? createEmptyCollectionPreference();
}

export function buildExtraSelectionKeys(
  extras: ChatTabPluginSelections,
): Set<string> {
  const keys = new Set<string>();
  for (const id of extras.collectionIds) {
    keys.add(id);
  }
  for (const ref of extras.skillRefs) {
    keys.add(`${ref.sourceId}/${ref.skillName}`);
  }
  for (const ref of extras.pluginRefs) {
    keys.add(`${ref.marketplaceId}/${ref.pluginName}`);
  }
  for (const ref of extras.mcpServerRefs ?? []) {
    keys.add(`${ref.serverId}/${ref.configId}`);
  }
  return keys;
}

export function toggleExtraSelectionKey(
  extras: ChatTabPluginSelections,
  row: UnifiedTableRow,
): ChatTabPluginSelections {
  const next: ChatTabPluginSelections = {
    collectionIds: [...extras.collectionIds],
    skillRefs: [...extras.skillRefs],
    pluginRefs: [...extras.pluginRefs],
    mcpServerRefs: [...(extras.mcpServerRefs ?? [])],
  };

  if (row.kind === 'collection') {
    if (next.collectionIds.includes(row.key)) {
      next.collectionIds = next.collectionIds.filter((id) => id !== row.key);
    } else {
      next.collectionIds = [...next.collectionIds, row.key].sort();
    }
  } else if (row.kind === 'skill') {
    const lastSlash = row.key.lastIndexOf('/');
    const sourceId = row.key.slice(0, lastSlash);
    const skillName = row.key.slice(lastSlash + 1);
    const exists = next.skillRefs.some(
      (ref) => ref.sourceId === sourceId && ref.skillName === skillName,
    );
    next.skillRefs = exists
      ? next.skillRefs.filter(
          (ref) => !(ref.sourceId === sourceId && ref.skillName === skillName),
        )
      : [...next.skillRefs, { sourceId, skillName }];
  } else if (row.kind === 'plugin') {
    const lastSlash = row.key.lastIndexOf('/');
    const marketplaceId = row.key.slice(0, lastSlash);
    const pluginName = row.key.slice(lastSlash + 1);
    const exists = next.pluginRefs.some(
      (ref) =>
        ref.marketplaceId === marketplaceId && ref.pluginName === pluginName,
    );
    next.pluginRefs = exists
      ? next.pluginRefs.filter(
          (ref) =>
            !(
              ref.marketplaceId === marketplaceId &&
              ref.pluginName === pluginName
            ),
        )
      : [...next.pluginRefs, { marketplaceId, pluginName }];
  } else if (row.kind === 'mcp') {
    const slash = row.key.indexOf('/');
    const serverId = row.key.slice(0, slash);
    const configId = row.key.slice(slash + 1);
    const list = next.mcpServerRefs ?? [];
    const exists = list.some(
      (ref) => ref.serverId === serverId && ref.configId === configId,
    );
    next.mcpServerRefs = exists
      ? list.filter(
          (ref) => !(ref.serverId === serverId && ref.configId === configId),
        )
      : [...list, { serverId, configId }];
  }

  return next;
}

export function buildSyntheticPipelineRow(
  item: PipelinePluginDefaultPreviewItem,
): UnifiedTablePipelineDerivedRow {
  const badges: UnifiedTableBadge[] = [
    { label: WORKFLOW_ITEM_LABEL, tone: 'info' },
  ];
  if (item.required) {
    badges.push({ label: 'Required', tone: 'danger' });
  }
  badges.push({ label: 'Missing', tone: 'warning' });

  return {
    rowOrigin: 'pipeline-derived',
    kind: item.kind === 'plugin' ? 'plugin' : 'skill',
    key: `__pipeline-default__:${item.defaultKey}`,
    name: item.displayName,
    description: item.displayDescription,
    source: item.displaySource,
    sourceSubtitle: item.displaySourceSubtitle ?? '',
    sourceIcon: item.kind === 'plugin' ? 'marketplace' : 'repo',
    lastUpdated: '',
    badges,
    toggleMode: item.required ? 'locked' : 'normal',
    toggleReason: item.required
      ? 'This workflow default is required and cannot be turned off.'
      : item.warning,
    viewDisabled: true,
  };
}

interface AnnotatedRowsResult {
  rows: UnifiedTableRow[];
  selectedKeys: Set<string>;
  defaultKeyToRowKey: Map<string, string>;
}

export function annotateRowsForCollection(
  catalogRows: UnifiedTableRow[],
  items: PipelinePluginDefaultPreviewItem[],
  preference: PipelinePluginCollectionPreference,
): AnnotatedRowsResult {
  const disabledKeys = new Set(preference.disabledDefaultKeys);
  const extraKeys = buildExtraSelectionKeys(preference.extraSelections);
  const selectedKeys = new Set<string>(extraKeys);
  const defaultKeyToRowKey = new Map<string, string>();
  const matchedCatalogKeys = new Set<string>();

  const itemsByCatalogKey = new Map<
    string,
    PipelinePluginDefaultPreviewItem[]
  >();
  const unmatchedItems: PipelinePluginDefaultPreviewItem[] = [];
  for (const item of items) {
    if (item.matchState === 'matched' && item.matchedCatalogKey) {
      const list = itemsByCatalogKey.get(item.matchedCatalogKey);
      if (list) {
        list.push(item);
      } else {
        itemsByCatalogKey.set(item.matchedCatalogKey, [item]);
      }
      matchedCatalogKeys.add(item.matchedCatalogKey);
    } else {
      unmatchedItems.push(item);
    }
  }

  const annotatedRows: UnifiedTableRow[] = catalogRows.map((row) => {
    const matchingItems = itemsByCatalogKey.get(row.key);
    if (!matchingItems || matchingItems.length === 0) {
      return row;
    }

    const required = matchingItems.some((item) => item.required);
    const badges: UnifiedTableBadge[] = [
      ...(row.badges ?? []),
      { label: WORKFLOW_ITEM_LABEL, tone: 'info' },
    ];
    if (required) {
      badges.push({ label: 'Required', tone: 'danger' });
    }

    const isAnyEnabled = matchingItems.some(
      (item) => !disabledKeys.has(item.defaultKey),
    );
    const isSelected = required ? true : isAnyEnabled;

    if (isSelected) {
      selectedKeys.add(row.key);
    }
    for (const item of matchingItems) {
      defaultKeyToRowKey.set(item.defaultKey, row.key);
    }

    return {
      ...row,
      badges,
      toggleMode: required ? 'locked' : (row.toggleMode ?? 'normal'),
      toggleReason: required
        ? 'This workflow default is required and cannot be turned off.'
        : row.toggleReason,
    };
  });

  for (const item of unmatchedItems) {
    const synthetic = buildSyntheticPipelineRow(item);
    annotatedRows.push(synthetic);
    defaultKeyToRowKey.set(item.defaultKey, synthetic.key);

    const isSelected = item.required
      ? true
      : !disabledKeys.has(item.defaultKey);
    if (isSelected) {
      selectedKeys.add(synthetic.key);
    }
  }

  return { rows: annotatedRows, selectedKeys, defaultKeyToRowKey };
}

interface ApplyToggleArgs {
  row: UnifiedTableRow;
  items: PipelinePluginDefaultPreviewItem[];
  preference: PipelinePluginCollectionPreference;
  selectedKeys: Set<string>;
}

export function applyToggleForCollection(
  args: ApplyToggleArgs,
): PipelinePluginCollectionPreference {
  const { row, items, preference, selectedKeys } = args;

  if (row.toggleMode === 'locked' || row.toggleMode === 'disabled') {
    return preference;
  }

  if (row.rowOrigin === 'pipeline-derived') {
    const defaultKey = row.key.startsWith('__pipeline-default__:')
      ? row.key.slice('__pipeline-default__:'.length)
      : null;
    if (!defaultKey) {
      return preference;
    }
    const wasSelected = selectedKeys.has(row.key);
    const nextDisabled = new Set(preference.disabledDefaultKeys);
    if (wasSelected) {
      nextDisabled.add(defaultKey);
    } else {
      nextDisabled.delete(defaultKey);
    }
    return {
      ...preference,
      disabledDefaultKeys: Array.from(nextDisabled).sort(),
    };
  }

  const matchingItems = items.filter(
    (item) =>
      item.matchState === 'matched' && item.matchedCatalogKey === row.key,
  );

  if (matchingItems.length > 0) {
    const wasSelected = selectedKeys.has(row.key);
    const nextDisabled = new Set(preference.disabledDefaultKeys);
    for (const item of matchingItems) {
      if (item.required) continue;
      if (wasSelected) {
        nextDisabled.add(item.defaultKey);
      } else {
        nextDisabled.delete(item.defaultKey);
      }
    }
    return {
      ...preference,
      disabledDefaultKeys: Array.from(nextDisabled).sort(),
    };
  }

  return {
    ...preference,
    extraSelections: toggleExtraSelectionKey(preference.extraSelections, row),
  };
}

export function groupPreviewItemsByCollection(
  items: PipelinePluginDefaultPreviewItem[],
): Record<string, PipelinePluginDefaultPreviewItem[]> {
  const out: Record<string, PipelinePluginDefaultPreviewItem[]> = {};
  for (const item of items) {
    const list = out[item.collectionId];
    if (list) {
      list.push(item);
    } else {
      out[item.collectionId] = [item];
    }
  }
  return out;
}
