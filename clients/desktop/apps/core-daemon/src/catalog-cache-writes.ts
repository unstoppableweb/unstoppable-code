import type { RuntimeModule } from '@canopy/core-runtime';
import {
  environmentPluginCacheRoots,
  type PluginCacheRootPaths,
} from '@canopy/core-runtime/node/catalog/plugin-cache-paths';
import {
  createPluginCacheDiskDigest,
  createPluginCacheDiskInstall,
  createPluginCacheStore,
  createWorkerCatalogCacheModule,
  type PluginCacheStore,
} from '@canopy/core-runtime/node/catalog/plugin-cache-store';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import { createMarketplaceDiskScan } from '@canopy/execution-engine/node/plugins/marketplace-scan';
import { createPluginCacheNormalizers } from '@canopy/execution-engine/node/plugins/plugin-cache-normalize';
import { resolveDaemonBundledPluginsDir } from './plugin-reads';

export interface DaemonCatalogCacheWritesOptions {
  readonly dataRoot: string;
  readonly flushDirectorySync: (directory: string) => void;
  readonly brandId?: string;
  readonly shareGate?: ShareAdmissionGate;
}

export interface ShareAdmissionGate {
  run<T>(work: () => Promise<T>): Promise<T>;
}

export function createShareAdmissionGate(): ShareAdmissionGate {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run: <T>(work: () => Promise<T>): Promise<T> => {
      const result = tail.then(work);
      tail = result.catch(() => undefined);
      return result;
    },
  };
}

export function daemonCatalogCacheRoots(
  options: DaemonCatalogCacheWritesOptions,
): PluginCacheRootPaths {
  const bundledPlugins = resolveDaemonBundledPluginsDir({
    ...(options.brandId !== undefined && { brandId: options.brandId }),
  });
  const codexHome = resolveCodexHomeFromEnvironment();
  return {
    ...environmentPluginCacheRoots(),
    ...(bundledPlugins !== undefined && { bundledPlugins }),
    ...(codexHome !== null && { codexHome }),
    data: options.dataRoot,
  };
}

export function createDaemonCatalogCacheWrites(
  options: DaemonCatalogCacheWritesOptions,
): RuntimeModule {
  return createDaemonCatalogCache(options).module;
}

export function createDaemonCatalogCache(
  options: DaemonCatalogCacheWritesOptions,
): { readonly module: RuntimeModule; readonly store: PluginCacheStore } {
  const storeOptions = {
    roots: daemonCatalogCacheRoots(options),
    port: {
      ...createPluginCacheNormalizers(() => options.dataRoot),
      install: createPluginCacheDiskInstall({
        dataRoot: options.dataRoot,
        flushDirectorySync: options.flushDirectorySync,
      }),
      digest: createPluginCacheDiskDigest(options.dataRoot),
    },
  };
  const store = createPluginCacheStore(storeOptions);
  const { shareGate } = options;
  const served: PluginCacheStore = shareGate
    ? {
        instance: store.instance,
        token: () => store.token(),
        assertCurrent: () => store.assertCurrent(),
        publish: (request) => store.publish(request),
        publishPair: (request) =>
          shareGate.run(() => store.publishPair(request)),
      }
    : store;
  return {
    store,
    module: createWorkerCatalogCacheModule(
      storeOptions,
      createMarketplaceDiskScan(options.dataRoot),
      served,
    ),
  };
}
