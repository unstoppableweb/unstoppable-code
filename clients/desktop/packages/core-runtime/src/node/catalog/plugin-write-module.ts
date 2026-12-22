import {
  CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_STREAM_DEFINITIONS,
  CORE_CATALOG_PLUGIN_WRITE_GRANTS,
  CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PLUGIN_WRITE_SCHEMA_REVISIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { RuntimeService } from '../../kernel/service-container';
import {
  createMarketplaceProgressStreamHandlers,
  type MarketplaceProgressHub,
} from './marketplace-progress';
import type { MarketplaceService } from './marketplace-service';
import {
  createCoreCatalogPluginWriteHandlers,
  type CoreCatalogPluginWriteHandlerOptions,
} from './plugin-write-handlers';

export { createRecommendedPluginsApply } from './recommended-plugins-apply';

/**
 * The daemon marketplace service (CAN-9911 T06) and the hub its progress goes
 * to. When given, add and refresh are attached from the service (on top of
 * any `host`), and the module also serves
 * `core.catalog.pluginMarketplace.progress`. Without it the module advertises
 * no progress stream and declines add/refresh like any unattached operation.
 */
export interface CoreCatalogPluginWriteMarketplace {
  readonly service: MarketplaceService;
  readonly progress: MarketplaceProgressHub;
}

/**
 * Grants admitted on the daemon for plugin/marketplace writes (CAN-3166 S9):
 * granted ONLY to the launching desktop's proven peer (`peer && window === null`),
 * never to renderer windows or arbitrary same-user peers.
 */
export const CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local];

export function createCoreCatalogPluginWriteModule(
  options: CoreCatalogPluginWriteHandlerOptions & {
    readonly marketplace?: CoreCatalogPluginWriteMarketplace;
    /**
     * The hub a host's own marketplace service reports to (CAN-9911 S1b):
     * the module serves its progress stream without taking add or refresh.
     */
    readonly progress?: MarketplaceProgressHub;
  } = {},
): RuntimeModule {
  const { marketplace, progress, ...handlerOptions } = options;
  if (marketplace === undefined)
    return defineRuntimeModule({
      name: 'core.catalog.plugin.writes',
      plane: 'core',
      services: progress ? [progressService(progress)] : [],
      definitions: {
        queries: {},
        instructions: CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS,
        streams: progress
          ? CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_STREAM_DEFINITIONS
          : {},
      },
      handlers: {
        queries: {},
        instructions: createCoreCatalogPluginWriteHandlers(handlerOptions),
        streams: progress
          ? createMarketplaceProgressStreamHandlers(progress)
          : {},
      },
      // CAN-9911: the origin-bearing ops are at revision 2.
      schemaRevisions: CORE_CATALOG_PLUGIN_WRITE_SCHEMA_REVISIONS,
    });
  // A composed T06 service alone never opts in to deletion or update.
  // Those require explicit attachment after the cleanup owners are ready.
  const { addMarketplace, refreshMarketplaces } =
    marketplace.service.pluginWriteHost();
  return defineRuntimeModule({
    name: 'core.catalog.plugin.writes',
    plane: 'core',
    services: [progressService(marketplace.progress)],
    definitions: {
      queries: {},
      instructions: CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS,
      streams: CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {},
      instructions: createCoreCatalogPluginWriteHandlers({
        ...handlerOptions,
        // Add and refresh come from the service; any other attached method
        // comes from `host`.
        host: {
          ...handlerOptions.host,
          addMarketplace,
          refreshMarketplaces,
        },
      }),
      streams: createMarketplaceProgressStreamHandlers(marketplace.progress),
    },
    // CAN-9911: the origin-bearing ops are at revision 2.
    schemaRevisions: CORE_CATALOG_PLUGIN_WRITE_SCHEMA_REVISIONS,
  });
}

function progressService(hub: MarketplaceProgressHub): RuntimeService {
  return {
    name: 'core.catalog.pluginMarketplace.progress',
    plane: 'core',
    start: (): void => undefined,
    stop: { 5: (): void => hub.dispose() },
  };
}
