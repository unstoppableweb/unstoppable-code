import type { RuntimeModule } from '@canopy/core-runtime';
import {
  CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS,
  createCoreCatalogPluginWriteModule,
} from '@canopy/core-runtime/node/catalog/plugin-write-module';

export { CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS };

export { createRecommendedPluginsApply } from '@canopy/core-runtime/node/catalog/plugin-write-module';

export function createDaemonPluginWritesModule(
  options: Parameters<typeof createCoreCatalogPluginWriteModule>[0] = {},
): RuntimeModule {
  return createCoreCatalogPluginWriteModule(options);
}
