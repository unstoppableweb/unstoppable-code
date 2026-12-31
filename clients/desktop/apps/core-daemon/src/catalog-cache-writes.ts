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

/*
 * CAN-9911 T03: the daemon is the single writer of `plugins_cache`
 * (`<data>/plugins-cache.json`) and `plugin_cache_index`
 * (`<data>/plugin-cache-index.json`). The same module serves the marketplace disk scan. Electron main keeps provider updates,
 * installing and plugin payload copies, and publishes the documents it
 * produces through `worker.catalog.cache.*`, served here to its proven peer
 * only. The catalog reads stay unobserved: the daemon holds no plugin copies,
 * so it never publishes a reader lease.
 */

export interface DaemonCatalogCacheWritesOptions {
  readonly dataRoot: string;
  /** core-platform's directory flush for the daemon's own OS. */
  readonly flushDirectorySync: (directory: string) => void;
  readonly brandId?: string;
  /** Orders peer index publications against an admitted marketplace add. */
  readonly shareGate?: ShareAdmissionGate;
}

/**
 * CAN-9911 S1 (CAN-9985): the share record (`shared`, `sharedUnknown`) lives
 * in `plugin_cache_index`, which only this daemon installs. A daemon
 * marketplace add holds the gate from its share admission until it settles,
 * and every peer index publication runs inside it, so no share lands
 * between the admission and the provider fetch it allowed. In-process only:
 * a holder never waits on Electron main, so main publishing while it holds
 * the marketplace lock cannot deadlock (the add holds that lock too).
 */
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

/** The roots this daemon resolves itself; callers can only attest digests. */
export function daemonCatalogCacheRoots(
  options: DaemonCatalogCacheWritesOptions,
): PluginCacheRootPaths {
  const bundledPlugins = resolveDaemonBundledPluginsDir({
    ...(options.brandId !== undefined && { brandId: options.brandId }),
  });
  // CODEX_HOME is the value its launcher forwards, resolved as main does.
  const codexHome = resolveCodexHomeFromEnvironment();
  return {
    ...environmentPluginCacheRoots(),
    ...(bundledPlugins !== undefined && { bundledPlugins }),
    ...(codexHome !== null && { codexHome }),
    data: options.dataRoot,
  };
}

/**
 * `worker.catalog.cache.publish` and `.publishPair` over this daemon's own
 * data root, for the bundled `core+worker` graph.
 */
export function createDaemonCatalogCacheWrites(
  options: DaemonCatalogCacheWritesOptions,
): RuntimeModule {
  return createDaemonCatalogCache(options).module;
}

/** The module and its one store, which the daemon's marketplace add shares (CAN-9911 S1). */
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
  // The add publishes through `store` itself; only the peer's wire
  // publications of the index wait on the gate.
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
