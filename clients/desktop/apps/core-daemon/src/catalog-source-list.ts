import type { MarketplaceService } from '@canopy/core-runtime/node/catalog/marketplace-service';
import { join } from 'node:path';
import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreCatalogSourceListQuery,
  isLegacyCodexChatPluginMarketplace,
  marketplaceCatalogSource,
} from '@canopy/core-runtime/node/catalog/plugin-cache-sources';
import { readPluginCatalogUnobservedAsync } from '@canopy/execution-engine/node/plugins/catalog-read-health';
import { parseGitHubRepo } from '@canopy/plugin-interop/github-repo';
import {
  CORE_CATALOG_SOURCE_QUERY_DEFINITIONS,
  type CatalogSource,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9057: the daemon's read-only `core.catalog.source.list`. It reads the
 * daemon-owned cache without a reader lease. A composed marketplace service
 * supplies the running operation for each source in the active plan.
 */

/**
 * The GitHub repository parser the source projection uses; the marketplace
 * host checks a source upsert's repository with it too (CAN-9911 L5).
 */
export const parseCatalogSourceRepo = parseGitHubRepo;

/** The plugin cache's sources under `dataRoot`; a legacy cache is refused as in Electron main. */
export async function listDaemonCatalogSources(
  dataRoot: string,
  refreshState?: MarketplaceService['refreshState'],
): Promise<CatalogSource[]> {
  const health = await readPluginCatalogUnobservedAsync(
    join(dataRoot, 'plugins-cache.json'),
  );
  if (health.state === 'absent') return [];
  if (health.state === 'legacy')
    throw new Error(
      "Couldn't use the plugin catalog because it is legacy. Plugin changes and execution are blocked.",
    );
  return health.data.marketplaces
    .filter((marketplace) => !isLegacyCodexChatPluginMarketplace(marketplace))
    .map((marketplace) =>
      marketplaceCatalogSource(
        marketplace,
        refreshState?.(marketplace.id).operationId ?? null,
        parseGitHubRepo,
      ),
    )
    .filter((source): source is CatalogSource => source !== null);
}

export function createDaemonCatalogSourceList(options: {
  dataRoot: string;
  refreshState?: MarketplaceService['refreshState'];
}): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.catalog.source.read',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_SOURCE_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.catalog.source.list': createCoreCatalogSourceListQuery({
          listSources: () =>
            listDaemonCatalogSources(options.dataRoot, options.refreshState),
        }),
      },
      instructions: {},
      streams: {},
    },
  });
}
