import {
  CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS,
  CORE_CATALOG_PLUGIN_READ_STREAM_DEFINITIONS,
  type CanopyErrorKind,
  type CanopyOperationCode,
  type CanopyRetryDirective,
  type CatalogMarketplaceOperationProgress,
  type CatalogPluginCatalogListParams,
  type CatalogPluginCatalogListResult,
  type CatalogPluginComponentReadParams,
  type CatalogPluginComponentReadResult,
  type CatalogPluginManifestPreviewParams,
  type CatalogPluginManifestPreviewResult,
  type CatalogPluginMarketplacesLoadCacheOnlyResult,
  type CatalogPluginMarketplacesLoadResult,
  type CatalogPluginPortableEnableRefResolveParams,
  type CatalogPluginPortableEnableRefResolveResult,
  type CatalogPluginPortableRefsResolveParams,
  type CatalogPluginPortableRefsResolveResult,
  type CatalogPluginRecommendedInspectParams,
  type CatalogPluginRecommendedInspectResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherStreamHandlerMap,
} from '../../runtime/types';
import {
  inspectRecommendedPluginsFromDataRoot,
  listPluginCatalogFromDataRoot,
  PluginComponentReadError,
  previewPluginManifestFromDataRoot,
  readDaemonPluginsCache,
  readPluginComponentFromDataRoot,
  RecommendedPluginsNotFoundError,
  resolvePortableEnableRefFromDataRoot,
  resolvePortableRefsFromDataRoot,
  toPortablePluginsCache,
  type PluginReadStorageOptions,
} from './plugin-read-storage';

/*
 * CAN-3166 S8: `core.catalog.plugin.*` read handlers and operation-progress
 * stream over a host port (or directly over a `dataRoot`). Kept separate from
 * sibling write-operation modules (S9).
 */

const NEVER: CanopyRetryDirective = { kind: 'never' };
const PROGRESS_HISTORY_LIMIT = 64;

function fail(
  kind: CanopyErrorKind,
  message: string,
  options: {
    readonly code?: CanopyOperationCode;
    readonly retry?: CanopyRetryDirective;
    readonly cause?: unknown;
  } = {},
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind,
      message,
      retry: options.retry ?? NEVER,
      ...(options.code !== undefined ? { code: options.code } : {}),
    },
    options.cause,
  );
}

/**
 * Bounded in-memory pub/sub hub for marketplace operation-progress events.
 * Streams on `core.catalog.plugin.operationProgress.events` subscribe here.
 */
export class PluginOperationProgressHub {
  private readonly listeners = new Set<
    (progress: CatalogMarketplaceOperationProgress) => void
  >();
  private readonly history: CatalogMarketplaceOperationProgress[] = [];

  emit(progress: CatalogMarketplaceOperationProgress): void {
    this.history.push(progress);
    if (this.history.length > PROGRESS_HISTORY_LIMIT) {
      this.history.shift();
    }
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(progress);
      } catch {
        // A failing subscriber never blocks delivery to others.
      }
    }
  }

  recent(): readonly CatalogMarketplaceOperationProgress[] {
    return this.history;
  }

  subscribe(
    listener: (progress: CatalogMarketplaceOperationProgress) => void,
  ): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.listeners.clear();
    this.history.length = 0;
  }
}

export interface CoreCatalogPluginReadHost {
  loadMarketplaces(
    reportProgress?: (progress: CatalogMarketplaceOperationProgress) => void,
  ): Promise<CatalogPluginMarketplacesLoadResult>;
  loadMarketplacesCacheOnly(): Promise<CatalogPluginMarketplacesLoadCacheOnlyResult>;
  readComponent(
    params: CatalogPluginComponentReadParams,
  ): Promise<CatalogPluginComponentReadResult>;
  previewManifest(
    params: CatalogPluginManifestPreviewParams,
  ): Promise<CatalogPluginManifestPreviewResult>;
  resolvePortableRefs(
    params: CatalogPluginPortableRefsResolveParams,
  ): Promise<CatalogPluginPortableRefsResolveResult>;
  resolvePortableEnableRef(
    params: CatalogPluginPortableEnableRefResolveParams,
  ): Promise<CatalogPluginPortableEnableRefResolveResult>;
  listCatalog(
    params: CatalogPluginCatalogListParams,
  ): Promise<CatalogPluginCatalogListResult>;
  inspectRecommended(
    params: CatalogPluginRecommendedInspectParams,
  ): Promise<CatalogPluginRecommendedInspectResult>;
}

export class PluginCatalogLegacyError extends Error {
  constructor() {
    super(
      "Couldn't use the plugin catalog because it is legacy. Plugin changes and execution are blocked.",
    );
    this.name = 'PluginCatalogLegacyError';
  }
}

export interface DataRootPluginReadHostOptions extends PluginReadStorageOptions {
  readonly dataRoot: string;
  readonly resolveBundledSkillsDir?: () => string | undefined;
}

export function createDataRootPluginReadHost(
  options: DataRootPluginReadHostOptions,
): CoreCatalogPluginReadHost {
  const { dataRoot, resolveBundledSkillsDir, ...staticStorageOptions } =
    options;
  const currentStorageOptions = (): PluginReadStorageOptions => {
    const resolvedBundledSkillsDir =
      staticStorageOptions.bundledSkillsDir ?? resolveBundledSkillsDir?.();
    return {
      ...staticStorageOptions,
      ...(resolvedBundledSkillsDir !== undefined
        ? { bundledSkillsDir: resolvedBundledSkillsDir }
        : {}),
    };
  };
  return {
    loadMarketplaces: async () => {
      const read = await readDaemonPluginsCache(dataRoot);
      if (read.state === 'legacy') throw new PluginCatalogLegacyError();
      if (read.state === 'absent' || read.cache.lastRefreshed === '') {
        return {
          cache:
            read.state === 'valid'
              ? toPortablePluginsCache(read.cache)
              : { version: 2, lastRefreshed: '', marketplaces: [] },
          needsRefresh: true,
        };
      }
      // Cached reads stay silent like the in-process path. The host fallback
      // owns running/error/completion progress when a refresh is needed.
      return {
        cache: toPortablePluginsCache(read.cache),
        needsRefresh: false,
      };
    },
    loadMarketplacesCacheOnly: async () => {
      const read = await readDaemonPluginsCache(dataRoot);
      if (read.state === 'legacy') throw new PluginCatalogLegacyError();
      return {
        cache:
          read.state === 'valid'
            ? toPortablePluginsCache(read.cache)
            : { version: 2, lastRefreshed: '', marketplaces: [] },
      };
    },
    readComponent: (params) =>
      readPluginComponentFromDataRoot(
        dataRoot,
        params,
        currentStorageOptions(),
      ),
    previewManifest: (params) =>
      previewPluginManifestFromDataRoot(dataRoot, params),
    resolvePortableRefs: (params) =>
      resolvePortableRefsFromDataRoot(
        dataRoot,
        params,
        currentStorageOptions(),
      ),
    resolvePortableEnableRef: (params) =>
      resolvePortableEnableRefFromDataRoot(
        dataRoot,
        params,
        currentStorageOptions(),
      ),
    listCatalog: () =>
      listPluginCatalogFromDataRoot(dataRoot, currentStorageOptions()),
    inspectRecommended: (params) =>
      inspectRecommendedPluginsFromDataRoot(
        dataRoot,
        params,
        currentStorageOptions(),
      ),
  };
}

export interface CoreCatalogPluginReadHandlers {
  readonly queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS
  >;
  readonly streams: CanopyDispatcherStreamHandlerMap<
    typeof CORE_CATALOG_PLUGIN_READ_STREAM_DEFINITIONS
  >;
}

export function createCoreCatalogPluginReadHandlers(options: {
  readonly host: CoreCatalogPluginReadHost;
  readonly progressHub?: PluginOperationProgressHub;
}): CoreCatalogPluginReadHandlers {
  const { host } = options;
  const hub = options.progressHub ?? new PluginOperationProgressHub();

  return {
    queries: {
      'core.catalog.plugin.marketplaces.load': async () => {
        try {
          return await host.loadMarketplaces((progress) => hub.emit(progress));
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          if (error instanceof PluginCatalogLegacyError) {
            throw fail('unavailable', error.message, {
              code: 'core.catalog.pluginCatalogLegacy',
              cause: error,
            });
          }
          throw fail('unavailable', 'Marketplaces could not be loaded.', {
            code: 'core.catalog.pluginReadUnavailable',
            retry: { kind: 'same_request' },
            cause: error,
          });
        }
      },
      'core.catalog.plugin.marketplaces.loadCacheOnly': async () => {
        try {
          return await host.loadMarketplacesCacheOnly();
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          if (error instanceof PluginCatalogLegacyError) {
            throw fail('unavailable', error.message, {
              code: 'core.catalog.pluginCatalogLegacy',
              cause: error,
            });
          }
          throw fail('unavailable', 'Cached marketplaces could not be read.', {
            code: 'core.catalog.pluginReadUnavailable',
            retry: { kind: 'same_request' },
            cause: error,
          });
        }
      },
      'core.catalog.plugin.component.read': async (params) => {
        try {
          return await host.readComponent(params);
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          if (error instanceof PluginComponentReadError) {
            if (error.reason === 'invalid') {
              throw fail('invalid_argument', error.message, {
                code: 'core.catalog.pluginComponentInvalid',
                cause: error,
              });
            }
            if (error.reason === 'not_found') {
              throw fail('not_found', error.message, {
                code: 'core.catalog.pluginComponentNotFound',
                cause: error,
              });
            }
          }
          throw fail('unavailable', 'The component file could not be read.', {
            code: 'core.catalog.pluginReadUnavailable',
            retry: { kind: 'same_request' },
            cause: error,
          });
        }
      },
      'core.catalog.plugin.manifest.preview': async (params) => {
        try {
          return await host.previewManifest(params);
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          throw fail(
            'unavailable',
            'The plugin manifest could not be previewed.',
            {
              code: 'core.catalog.pluginReadUnavailable',
              retry: { kind: 'same_request' },
              cause: error,
            },
          );
        }
      },
      'core.catalog.plugin.portableRefs.resolve': async (params) => {
        try {
          return await host.resolvePortableRefs(params);
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          throw fail(
            'unavailable',
            'Portable plugin references could not be resolved.',
            {
              code: 'core.catalog.pluginReadUnavailable',
              retry: { kind: 'same_request' },
              cause: error,
            },
          );
        }
      },
      'core.catalog.plugin.portableEnableRef.resolve': async (params) => {
        try {
          return await host.resolvePortableEnableRef(params);
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          throw fail(
            'unavailable',
            'Portable plugin enable reference could not be resolved.',
            {
              code: 'core.catalog.pluginReadUnavailable',
              retry: { kind: 'same_request' },
              cause: error,
            },
          );
        }
      },
      'core.catalog.plugin.catalog.list': async (params) => {
        try {
          return await host.listCatalog(params);
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          throw fail('unavailable', 'The plugin catalog could not be read.', {
            code: 'core.catalog.pluginCatalogUnavailable',
            retry: { kind: 'same_request' },
            cause: error,
          });
        }
      },
      'core.catalog.plugin.recommended.inspect': async (params) => {
        try {
          return await host.inspectRecommended(params);
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          if (error instanceof RecommendedPluginsNotFoundError) {
            throw fail('not_found', error.message, {
              code: 'core.catalog.pluginRecommendedNotFound',
              cause: error,
            });
          }
          throw fail(
            'unavailable',
            'Recommended plugins could not be inspected.',
            {
              code: 'core.catalog.pluginReadUnavailable',
              retry: { kind: 'same_request' },
              cause: error,
            },
          );
        }
      },
    },
    streams: {
      'core.catalog.plugin.operationProgress.events': (
        params,
        _context,
        sink,
      ): Promise<(() => void) | void> => {
        const filter = params.operation;
        const matches = (
          progress: CatalogMarketplaceOperationProgress,
        ): boolean => filter === undefined || progress.operation === filter;
        let unsubscribe = (): void => undefined;
        unsubscribe = hub.subscribe((progress) => {
          if (!matches(progress)) return;
          if (sink.emit({ progress }) === null) unsubscribe();
        });
        return Promise.resolve(unsubscribe);
      },
    },
  };
}

export function createCoreCatalogPluginReadModule(
  options: DataRootPluginReadHostOptions & {
    readonly host?: CoreCatalogPluginReadHost;
    readonly progressHub?: PluginOperationProgressHub;
  },
): RuntimeModule {
  const progressHub = options.progressHub ?? new PluginOperationProgressHub();
  const host = options.host ?? createDataRootPluginReadHost(options);
  const handlers = createCoreCatalogPluginReadHandlers({ host, progressHub });
  return defineRuntimeModule({
    name: 'core.catalog.plugin.read',
    plane: 'core',
    services: [
      {
        name: 'core.catalog.plugin.progress',
        plane: 'core',
        start: (): void => undefined,
        stop: {
          5: (): void => {
            progressHub.dispose();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_CATALOG_PLUGIN_READ_QUERY_DEFINITIONS,
      instructions: {},
      streams: CORE_CATALOG_PLUGIN_READ_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: handlers.queries,
      instructions: {},
      streams: handlers.streams,
    },
  });
}

export {
  inspectRecommendedPluginsFromDataRoot,
  listPluginCatalogFromDataRoot,
  PluginCatalogUnavailableError,
  PluginComponentReadError,
  previewPluginManifestFromDataRoot,
  readDaemonPluginsCache,
  readPluginComponentFromDataRoot,
  RecommendedPluginsNotFoundError,
  resolvePortableEnableRefFromDataRoot,
  resolvePortableRefsFromDataRoot,
  toPortablePluginRow,
  type PluginReadStorageOptions,
} from './plugin-read-storage';
