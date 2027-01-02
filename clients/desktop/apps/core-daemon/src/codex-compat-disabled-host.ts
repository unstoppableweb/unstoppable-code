import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import { isLegacyCodexChatPluginMarketplace } from '@canopy/core-runtime/node/catalog/plugin-cache-sources';
import { toPortablePluginRow } from '@canopy/core-runtime/node/catalog/plugin-read-handlers';
import { isManagedPluginMarketplaceId } from '@canopy/core-runtime/node/catalog/plugin-write-security';
import type { PreferenceMigrationStore } from '@canopy/core-runtime/node/preferences/domain';
import { readPluginCatalogUnobservedAsync } from '@canopy/execution-engine/node/plugins/catalog-read-health';
import {
  CatalogPluginCodexCompatResultSchema,
  CORE_CATALOG_PLUGIN_WRITE_CODES,
} from '@canopy/protocol/canopy-core';
import type { WriteLatch } from './write-latch';

export function createDaemonCodexCompatDisabledHost(options: {
  readonly dataRoot: string;
  readonly preferences: Pick<PreferenceMigrationStore, 'update'>;
  readonly writes: Pick<WriteLatch, 'admit'>;
}): CoreCatalogPluginWriteHost['setCodexCompatDisabled'] {
  const declined = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'capability_unavailable',
      code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached,
      message: 'This plugin setting is saved by the desktop app.',
      retry: { kind: 'never' },
    });
  return async ({
    marketplaceId,
    pluginName,
    disabled,
  }): ReturnType<CoreCatalogPluginWriteHost['setCodexCompatDisabled']> => {
    const read = await readPluginCatalogUnobservedAsync(
      join(options.dataRoot, 'plugins-cache.json'),
    );
    if (
      read.state !== 'valid' ||
      read.recovered !== undefined ||
      read.data.lastRefreshed === '' ||
      isManagedPluginMarketplaceId(marketplaceId)
    ) {
      throw declined();
    }
    const lower = pluginName.toLowerCase();
    const plugin = read.data.marketplaces
      .find(
        (entry) =>
          entry.id === marketplaceId &&
          !isLegacyCodexChatPluginMarketplace(entry),
      )
      ?.plugins.find((entry) => entry.name.toLowerCase() === lower);
    if (!plugin) return { success: false, error: 'Plugin not found.' };
    const reply = CatalogPluginCodexCompatResultSchema.safeParse({
      success: true,
      data: { ...toPortablePluginRow(plugin), codexCompatDisabled: disabled },
    });
    if (!reply.success) throw declined();
    try {
      options.writes.admit('client');
    } catch {
      throw declined();
    }
    const key = `${marketplaceId}/${plugin.name.toLowerCase()}`;
    await options.preferences.update((latest) => {
      const current = new Set(latest.codexCompatDisabledPlugins ?? []);
      if (disabled) current.add(key);
      else current.delete(key);
      return { codexCompatDisabledPlugins: [...current] };
    });
    return reply.data;
  };
}
