import { useEffect, useState } from 'react';

export interface PluginMentionDetails {
  readonly logoUrl?: string;
  readonly description?: string;
}

type DetailsByPlugin = ReadonlyMap<string, PluginMentionDetails>;

let catalog: Promise<DetailsByPlugin> | null = null;
const CATALOG_WRITES: ReadonlySet<string> = new Set([
  'load',
  'refresh',
  'update',
]);
let revision = 0;
const listeners = new Set<() => void>();
let unsubscribeProgress: (() => void) | null = null;

function watchCatalog(listener: () => void): () => void {
  listeners.add(listener);
  if (
    !unsubscribeProgress &&
    typeof window.plugins.onMarketplaceOperationProgress === 'function'
  ) {
    unsubscribeProgress = window.plugins.onMarketplaceOperationProgress(
      (progress) => {
        if (
          !CATALOG_WRITES.has(progress.operation) ||
          progress.status !== 'complete'
        ) {
          return;
        }
        catalog = null;
        revision += 1;
        for (const notify of listeners) notify();
      },
    );
  }
  return (): void => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    catalog = null;
    unsubscribeProgress?.();
    unsubscribeProgress = null;
  };
}

function pluginKey(marketplaceId: string, pluginName: string): string {
  return `${marketplaceId}/${pluginName.toLowerCase()}`;
}

function loadCatalog(): Promise<DetailsByPlugin> {
  catalog ??= window.plugins
    .loadMarketplacesCacheOnly()
    .then((result) => {
      const details = new Map<string, PluginMentionDetails>();
      if (!result.success || !result.data) {
        catalog = null;
        return details;
      }
      for (const marketplace of result.data.marketplaces) {
        for (const plugin of marketplace.plugins) {
          const logoUrl =
            plugin.logoUrl ??
            plugin.facets.codex?.logoUrl ??
            plugin.facets.claude?.logoUrl;
          const description = plugin.description?.trim();
          details.set(pluginKey(marketplace.id, plugin.name), {
            ...(logoUrl ? { logoUrl } : {}),
            ...(description ? { description } : {}),
          });
        }
      }
      return details;
    })
    .catch(() => {
      catalog = null;
      return new Map();
    });
  return catalog;
}

export function usePluginMentionDetails(
  marketplaceId: string,
  pluginName: string,
): PluginMentionDetails | null {
  const [details, setDetails] = useState<PluginMentionDetails | null>(null);
  const [catalogRevision, setCatalogRevision] = useState(revision);
  useEffect(() => watchCatalog(() => setCatalogRevision(revision)), []);
  useEffect(() => {
    let cancelled = false;
    void loadCatalog().then((byPlugin) => {
      if (!cancelled) {
        setDetails(byPlugin.get(pluginKey(marketplaceId, pluginName)) ?? null);
      }
    });
    return (): void => {
      cancelled = true;
    };
  }, [marketplaceId, pluginName, catalogRevision]);
  return details;
}
