import type { CatalogRecommendedConnectorsListResult } from '@canopy/protocol/canopy-core';
import {
  installedSelectionIsDisabled,
  type InstalledItemSnapshotState,
} from '@canopy/ui-shared';
import { recommendedConnectorsNeedingAttentionItems } from '@canopy/ui-app/capability';

type McpRefs = readonly { readonly serverId: string }[];

export interface CollectionMcpRefs {
  readonly key: string;
  readonly byId: ReadonlyMap<string, McpRefs>;
}

const NONE: CatalogRecommendedConnectorsListResult['items'] = [];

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
