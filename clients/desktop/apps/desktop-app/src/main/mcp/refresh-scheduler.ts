import { isE2eBuild } from '../lib/e2e-gate';
import {
  isRealisticStartupPerformanceEnabled,
  recordRealisticStartupPerformanceEvent,
} from '../lib/realistic-startup-performance';
import type { CuratedPluginSyncResult } from '../plugins/curated-plugin-sync';

export const CURATED_MCP_REFRESH_INTERVAL_MS = 6 * 60 * 60_000;

interface CuratedMcpRefreshSteps {
  refreshCatalog: () => Promise<unknown>;
  refreshTools: () => Promise<unknown>;
  syncCuratedPlugins: () => Promise<CuratedPluginSyncResult | null>;
  refreshInvocableInventory: () => Promise<unknown>;
}

const REFRESH_STEPS: CuratedMcpRefreshSteps = {
  refreshCatalog: async () => {
    const { listCuratedMcpServers } = await import('./curated-catalog');
    return listCuratedMcpServers();
  },
  refreshTools: async () => {
    const { refreshStaleMcpTools } = await import('./tool-discovery');
    return refreshStaleMcpTools();
  },
  syncCuratedPlugins: async () => {
    const { syncCuratedPluginsForRefresh } =
      await import('../plugins/plugin-service');
    return syncCuratedPluginsForRefresh();
  },
  refreshInvocableInventory: async () => {
    const { refreshInvocableInventoryAfterMutation } =
      await import('../plugins/invocable-inventory-service');
    refreshInvocableInventoryAfterMutation('curated-plugin-sync');
  },
};

async function runCuratedMcpRefresh(): Promise<void> {
  try {
    await REFRESH_STEPS.refreshCatalog();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('[curated-mcp-refresh] catalog refresh failed:', error);
  }
  try {
    await REFRESH_STEPS.refreshTools();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('[curated-mcp-refresh] tool refresh failed:', error);
  }
  try {
    const result = await REFRESH_STEPS.syncCuratedPlugins();
    if (result?.status === 'synced') {
      try {
        await REFRESH_STEPS.refreshInvocableInventory();
      } catch (error) {
        // eslint-disable-next-line no-console
        console.warn(
          '[curated-mcp-refresh] invocable inventory refresh failed:',
          error,
        );
      }
    }
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('[curated-mcp-refresh] curated plugin sync failed:', error);
  }
}

let activeDisposer: (() => void) | null = null;

export function startCuratedMcpRefresh(): () => void {
  if (isE2eBuild() && !isRealisticStartupPerformanceEnabled()) {
    return (): void => undefined;
  }
  if (activeDisposer) return activeDisposer;

  const run = (): void => {
    recordRealisticStartupPerformanceEvent('startup:curated-mcp:started');
    void runCuratedMcpRefresh().finally(() => {
      recordRealisticStartupPerformanceEvent('startup:curated-mcp:completed');
    });
  };
  run();

  const timer = setInterval(run, CURATED_MCP_REFRESH_INTERVAL_MS);
  timer.unref?.();

  const dispose = (): void => {
    if (activeDisposer !== dispose) return;
    clearInterval(timer);
    activeDisposer = null;
  };
  activeDisposer = dispose;
  return dispose;
}
