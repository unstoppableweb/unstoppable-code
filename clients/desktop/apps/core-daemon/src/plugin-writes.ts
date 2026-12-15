import type { RuntimeModule } from '@canopy/core-runtime';
import {
  CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS,
  createCoreCatalogPluginWriteModule,
} from '@canopy/core-runtime/node/catalog/plugin-write-module';

export { CORE_CATALOG_PLUGIN_WRITE_CALLER_GRANTS };

/**
 * Daemon composition for `core.catalog.*` plugin and marketplace writes
 * (CAN-3166 S9). Serves all 11 write instructions to the launching desktop's
 * proven peer over a live lease. Without an attached single-writer host (while
 * `plugins_cache`, `preferences`, and `workspace_manifest` remain owned by
 * Electron main in `storage-ownership.generated.ts`), every call still runs
 * full protocol and security validation first, then refuses
 * `capability_unavailable` (`core.catalog.pluginWrite.hostUnattached`) without
 * touching disk.
 */
export function createDaemonPluginWritesModule(
  options: Parameters<typeof createCoreCatalogPluginWriteModule>[0] = {},
): RuntimeModule {
  return createCoreCatalogPluginWriteModule(options);
}
