import type { CuratedPluginEntry } from '@canopy/protocol/plugin-catalog';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import type { CuratedPipelineListResponse } from '@canopy/protocol/pipeline-catalog';
import type { CuratedAutomationListResponse } from '@canopy/protocol/automation-catalog';
import type {
  PublicShareDirectoryItem,
  PublicShareDirectoryKind,
} from '@/lib/public-share-directory';
import type { SystemMarketplaceCatalog } from '@/lib/plugin-marketplaces/marketplace-catalog';

/** Type-only imports: this contract is safe to consume from client components. */
export type MarketplacePublicEntry = Omit<PublicShareDirectoryItem, 'kind'> & {
  kind: PublicShareDirectoryKind | 'collection';
};

export interface MarketplaceWorkflowLane {
  status: 'available' | 'unavailable';
  count: number | null;
  hasNextPage: boolean | null;
}

/** Append/retry uses kind-qualified identity, replacing existing rows in place. */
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
  /** Kind-qualified identities; equal UUIDs in different kinds never collide. */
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
    /** Only the public directory; supplemental lanes do not inflate totals. */
    counts: Record<PublicShareDirectoryKind | 'collection', number>;
    redirectPage: number | null;
    /** Workflows totals are unknown while either directory lane is unavailable. */
    total?: number | null;
    totalsComplete?: boolean;
    /** False means a failed lane prevents concluding that pagination is exhausted. */
    hasNextPageKnown?: boolean;
    workflowLanes?: Record<'pipeline' | 'automation', MarketplaceWorkflowLane>;
  };
  unavailableLanes: string[];
}

/** Verify the actual JSON boundary, rejecting Dates, Maps and class instances. */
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

/** The catalog lanes New Customize's Related reads on Portal detail pages. */
export interface RemoteControlRelatedCatalog {
  readonly systemMarketplaces: SystemMarketplaceCatalog[];
  readonly curatedPlugins: CuratedPluginEntry[];
  /** A lane couldn't be read; the others are still served. */
  readonly failed: boolean;
  /** The signed-in account, which the list folds its own shares in by. */
  readonly viewerId: string | null;
}
