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
 * plugin cache Electron main writes, without observing plugin copies, so it
 * publishes no reader lease and writes nothing. It never claims the cache's
 * writer and reports no running refresh: Electron main reads in process while
 * one of its refreshes runs.
 */

/** The plugin cache's sources under `dataRoot`; a legacy cache is refused as in Electron main. */
export async function listDaemonCatalogSources(
  dataRoot: string,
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
      marketplaceCatalogSource(marketplace, null, parseGitHubRepo),
    )
    .filter((source): source is CatalogSource => source !== null);
}

export function createDaemonCatalogSourceList(options: {
  dataRoot: string;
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
          listSources: () => listDaemonCatalogSources(options.dataRoot),
        }),
      },
      instructions: {},
      streams: {},
    },
  });
}
