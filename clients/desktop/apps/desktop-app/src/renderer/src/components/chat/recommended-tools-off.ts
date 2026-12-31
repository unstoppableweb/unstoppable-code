import type { CatalogRecommendedConnectorsListResult } from '@canopy/protocol/canopy-core';
import {
  installedSelectionIsDisabled,
  type InstalledItemSnapshotState,
} from '@canopy/ui-shared';
import { recommendedConnectorsNeedingAttentionItems } from '@canopy/ui-app/capability';

type McpRefs = readonly { readonly serverId: string }[];

/** The selected Collections' MCP refs, for the Collection ids in `key`. */
export interface CollectionMcpRefs {
  readonly key: string;
  readonly byId: ReadonlyMap<string, McpRefs>;
}

const NONE: CatalogRecommendedConnectorsListResult['items'] = [];

/**
 * The recommended tools a desktop chat doesn't turn on (CAN-8460 phases 05a
 * and 05b): neither its own MCP refs nor those of the selected Collections a
 * chat runs turn them on. As in the plugin resolver, a disabled Collection
 * adds nothing; with no status read, no Collection is credited. None while
 * the selected Collections (`collectionIdsKey`) or their status still load.
 */
export function recommendedToolsOffItems(
  read: CatalogRecommendedConnectorsListResult,
  selections: { readonly mcpServerRefs?: McpRefs } | null | undefined,
  collectionIdsKey: string,
  collections: CollectionMcpRefs,
  status: InstalledItemSnapshotState,
): CatalogRecommendedConnectorsListResult['items'] {
  let fromCollections: McpRefs = [];
  if (collectionIdsKey !== '') {
    if (collections.key !== collectionIdsKey || status.kind === 'loading')
      return NONE;
    if (status.kind === 'ready') {
      const { snapshot } = status;
      fromCollections = [...collections.byId].flatMap(([collectionId, refs]) =>
        installedSelectionIsDisabled(snapshot, {
          kind: 'collection',
          collectionId,
        })
          ? []
          : refs,
      );
    }
  }
  return recommendedConnectorsNeedingAttentionItems(read, {
    mcpServerRefs: [...(selections?.mcpServerRefs ?? []), ...fromCollections],
  });
}
