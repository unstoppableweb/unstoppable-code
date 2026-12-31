import { closeSync, fsyncSync, openSync } from 'node:fs';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { environmentPluginCacheRoots } from '@canopy/core-runtime/node/catalog/plugin-cache-paths';
import {
  createPluginCacheDiskDigest,
  createPluginCacheDiskInstall,
  createWorkerCatalogCacheModule,
} from '@canopy/core-runtime/node/catalog/plugin-cache-store';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import { WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { createMarketplaceDiskScan } from '@canopy/execution-engine/node/plugins/marketplace-scan';
import { createPluginCacheNormalizers } from '@canopy/execution-engine/node/plugins/plugin-cache-normalize';
import type { DaemonCatalogCacheClient } from '../../lib/daemon-catalog-cache-route';
import { getDataDir } from '../../lib/paths';
import { getBundledPluginsDir } from '../../pipelines/config-paths';

/**
 * Test harness for goldens that drive the real plugin service without a
 * daemon process (CAN-9911 T03): a daemon session whose
 * `worker.catalog.cache.*` calls run the daemon's own handler, normalizers
 * and admitted install over the data root the test selected. It validates
 * every request against the operation's schema, as the daemon does, so the
 * main facade is exercised unchanged.
 */
export function inProcessCatalogCacheSession(): () => Promise<DaemonCatalogCacheClient> {
  const flushDirectorySync = (directory: string): void => {
    try {
      const fd = openSync(directory, 'r');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      // Directory flushes are best effort on hosts without them.
    }
  };
  const module = createWorkerCatalogCacheModule(
    {
      roots: {
        ...environmentPluginCacheRoots(),
        // Read per call, as the daemon reads its environment.
        get codexHome(): string | undefined {
          return resolveCodexHomeFromEnvironment() ?? undefined;
        },
        get data(): string {
          return getDataDir();
        },
        get bundledPlugins(): string {
          return getBundledPluginsDir();
        },
      },
      port: {
        ...createPluginCacheNormalizers(getDataDir),
        install: (document, data) =>
          createPluginCacheDiskInstall({
            dataRoot: getDataDir(),
            flushDirectorySync,
          })(document, data),
        digest: () => createPluginCacheDiskDigest(getDataDir())(),
      },
    },
    {
      scan: (request) => createMarketplaceDiskScan(getDataDir()).scan(request),
    },
  );
  const handlers = module.handlers.instructions;
  const context = {
    caller: {
      principalId: 'desktop-owner',
      clientInstanceId: 'electron-main:catalog-cache',
    },
    signal: new AbortController().signal,
  } as unknown as CanopyHandlerContext;
  const instruction = async (
    name: string,
    params: unknown,
  ): Promise<unknown> => {
    if (name === 'worker.catalog.cache.publish')
      return await handlers['worker.catalog.cache.publish'](
        WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS[name].params.parse(params),
        context,
      );
    if (name === 'worker.catalog.cache.publishPair')
      return await handlers['worker.catalog.cache.publishPair'](
        WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS[name].params.parse(params),
        context,
      );
    throw new Error(`${name} is not served by this harness.`);
  };
  const query = async (name: string, params: unknown): Promise<unknown> => {
    const definition = module.definitions.queries[name];
    return definition.result.parse(
      await module.handlers.queries[name](
        definition.params.parse(params),
        context,
      ),
    );
  };
  const client = {
    query: query as unknown as DaemonCatalogCacheClient['query'],
    signal: new AbortController().signal,
    manifest: { has: (): boolean => true },
    instruction:
      instruction as unknown as DaemonCatalogCacheClient['instruction'],
  };
  return () => Promise.resolve(client);
}
