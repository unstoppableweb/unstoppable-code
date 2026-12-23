import type { RuntimeModule } from '@canopy/core-runtime';
import {
  CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS,
  createCoreCatalogPluginWriteModule,
} from '@canopy/core-runtime/node/catalog/plugin-write-module';

export { CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS };

export { createRecommendedPluginsApply } from '@canopy/core-runtime/node/catalog/plugin-write-module';

/**
 * Serve only the launching desktop's proven peer over a live lease.
 * The bundled graph attaches each operation as its writers become available.
 * A missing method still refuses before any effect with hostUnattached.
 */
export function createDaemonPluginWritesModule(
  options: Parameters<typeof createCoreCatalogPluginWriteModule>[0] = {},
): RuntimeModule {
  return createCoreCatalogPluginWriteModule(options);
}
