import { join } from 'node:path';
import type { PluginsCache } from '../../types/plugins';
import {
  decodePluginCacheIndex,
  decodePluginCatalog,
  readPluginCatalogUnobservedAsync,
} from './catalog-read-health';
import { stripPluginSourceCredentials } from './plugin-copy';

/*
 * CAN-9911 T03: the format rules the plugin catalog's single writer applies
 * before it installs `plugins-cache.json` or `plugin-cache-index.json`. They
 * read the stored catalog unobserved (no reader lease) and write nothing;
 * the admitted install belongs to the writer that composes them.
 */

export interface PluginCacheNormalizers {
  /** True when the stored catalog is a legacy (version 1) document. */
  readonly catalogIsLegacy: () => Promise<boolean>;
  /**
   * Merge a catalog with host paths over the stored one, keeping the stored
   * provider stamp unless `advanceProviderStamp`, redact provenance source
   * credentials, and return the serializable committed document.
   */
  readonly normalizeCatalog: (
    catalog: unknown,
    advanceProviderStamp: boolean,
  ) => Promise<PluginsCache>;
  /** Validate an index with host paths and return its serializable form. */
  readonly normalizeIndex: (index: unknown) => unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every catalog writer redacts provenance, retained rows included. */
function redactProvenance(cache: PluginsCache): void {
  for (const marketplace of cache.marketplaces)
    for (const plugin of marketplace.plugins)
      for (const provenance of [
        plugin.provenance,
        plugin.facets.claude?.provenance,
        plugin.facets.codex?.provenance,
        plugin.facets.codexCompatibility?.provenance,
      ])
        if (provenance)
          provenance.sourceUrl = stripPluginSourceCredentials(
            provenance.sourceUrl,
          );
}

/** The rules over one data root; `dataRoot` is read on every call. */
export function createPluginCacheNormalizers(
  dataRoot: () => string,
): PluginCacheNormalizers {
  const catalogPath = (): string => join(dataRoot(), 'plugins-cache.json');
  return {
    catalogIsLegacy: async () =>
      (await readPluginCatalogUnobservedAsync(catalogPath())).state ===
      'legacy',
    normalizeCatalog: async (cache, advanceProviderStamp) => {
      if (!isRecord(cache))
        throw new Error('The plugin catalog is not an object.');
      const previous = await readPluginCatalogUnobservedAsync(catalogPath());
      const latest = previous.state === 'valid' ? previous.data : undefined;
      const outgoing = decodePluginCatalog({
        ...latest,
        ...cache,
        lastProviderRefreshAt: advanceProviderStamp
          ? cache.lastProviderRefreshAt
          : latest?.lastProviderRefreshAt,
      });
      if (outgoing.state !== 'valid')
        throw new Error(
          "Couldn't save the plugin catalog because the updated data doesn't match the supported format. The existing file hasn't changed.",
        );
      redactProvenance(outgoing.data);
      const serializable: unknown = JSON.parse(JSON.stringify(outgoing.data));
      const committed = decodePluginCatalog(serializable);
      if (committed.state !== 'valid')
        throw new Error('Normalized plugin catalog is not serializable.');
      return committed.data;
    },
    normalizeIndex: (index) => {
      const serializable: unknown = JSON.parse(JSON.stringify(index));
      const outgoing = decodePluginCacheIndex(serializable);
      if (outgoing.state !== 'valid')
        throw new Error(
          "Couldn't save the plugin cache index because the updated data doesn't match the supported format. The existing file hasn't changed.",
        );
      return outgoing.data;
    },
  };
}
