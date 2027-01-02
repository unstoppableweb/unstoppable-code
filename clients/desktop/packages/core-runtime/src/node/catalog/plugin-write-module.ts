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
import {
  createCoreCatalogPluginWriteHandlers,
  type CoreCatalogPluginWriteHandlerOptions,
} from './plugin-write-handlers';

export { createRecommendedPluginsApply } from './recommended-plugins-apply';

export const CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_CATALOG_PLUGIN_WRITE_GRANTS.local];

export function createCoreCatalogPluginWriteModule(
  options: CoreCatalogPluginWriteHandlerOptions & {
    readonly progress?: MarketplaceProgressHub;
  } = {},
): RuntimeModule {
  const { progress, ...handlerOptions } = options;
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
