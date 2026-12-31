import type { CuratedPluginEntry } from '@canopy/protocol/plugin-catalog';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import type { CuratedPipelineListResponse } from '@canopy/protocol/pipeline-catalog';
import type { CuratedAutomationListResponse } from '@canopy/protocol/automation-catalog';
import type {
  PublicShareDirectoryItem,
  PublicShareDirectoryKind,
} from '@/lib/public-share-directory';
import type { SystemMarketplaceCatalog } from '@/lib/plugin-marketplaces/marketplace-catalog';

export type MarketplacePublicEntry = Omit<PublicShareDirectoryItem, 'kind'> & {
  kind: PublicShareDirectoryKind | 'collection';
};

export interface MarketplaceWorkflowLane {
  status: 'available' | 'unavailable';
  count: number | null;
  hasNextPage: boolean | null;
}

export function mergeMarketplacePublicEntries(
  previous: readonly MarketplacePublicEntry[],
  incoming: readonly MarketplacePublicEntry[],
): MarketplacePublicEntry[] {
  const rows = new Map<string, MarketplacePublicEntry>();
  for (const entry of [...previous, ...incoming]) {
    const id =
      entry.externalId ??
      entry.sharePath.slice(entry.sharePath.lastIndexOf('/') + 1);
    rows.set(`${entry.kind}:${id}`, entry);
  }
  return [...rows.values()];
}

export interface MarketplaceCatalogView {
  principal: 'guest' | 'account';
  publicEntries: MarketplacePublicEntry[];
  installedEntries: MarketplacePublicEntry[];
  installedIds: string[];
  curatedPlugins: CuratedPluginEntry[];
  curatedMcpServers: CuratedMcpServerEntry[];
  curatedAutomations: CuratedAutomationListResponse;
  curatedPipelines: CuratedPipelineListResponse;
  systemMarketplaces: SystemMarketplaceCatalog[];
  publicAgentsAvailable: boolean;
  publicProjectTemplatesAvailable: boolean;
  paging: {
    status: 'available' | 'unavailable';
    page: number;
    query: string;
    hasNextPage: boolean;
    counts: Record<PublicShareDirectoryKind | 'collection', number>;
    redirectPage: number | null;
    total?: number | null;
    totalsComplete?: boolean;
    hasNextPageKnown?: boolean;
    workflowLanes?: Record<'pipeline' | 'automation', MarketplaceWorkflowLane>;
  };
  unavailableLanes: string[];
}

export function assertMarketplaceJson(value: unknown): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    value.forEach(assertMarketplaceJson);
    return;
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    Object.values(value).forEach(assertMarketplaceJson);
    return;
  }
  throw new Error('Marketplace view must contain only JSON values');
}

export interface RemoteControlRelatedCatalog {
  readonly systemMarketplaces: SystemMarketplaceCatalog[];
  readonly curatedPlugins: CuratedPluginEntry[];
  readonly failed: boolean;
  readonly viewerId: string | null;
}
