import {
  CORE_CATALOG_INVOCABLE_INVENTORY_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_INVOCABLE_INVENTORY_QUERY_DEFINITIONS,
  type CatalogInvocableInventoryChatListParams,
  type CatalogInvocableInventoryChatListResult,
  type CatalogInvocableInventoryChatResolveParams,
  type CatalogInvocableInventoryChatResolveResult,
  type CatalogInvocableInventoryLoadParams,
  type CatalogInvocableInventoryLoadResult,
  type CatalogInvocableInventoryRefreshParams,
  type CatalogInvocableInventoryRefreshResult,
  type CatalogInvocableInventoryResolveParams,
  type CatalogInvocableInventoryResolveResult,
  type CoreCatalogInvocableInventoryErrorCode,
  type InvocableInventoryEntry,
  type InvocableInventoryProvider,
} from '@canopy/protocol/canopy-core';
import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { RuntimeService } from '../../kernel/service-container';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyHandlerContext,
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
} from '../../runtime/types';
import {
  fitInvocableInventoryCache,
  type InvocableInventoryCacheRecord,
  type InvocableInventoryStore,
} from './invocable-inventory-store';

/** Bursts of list calls share one inherited Cursor re-check. */
const INHERITED_RECHECK_INTERVAL_MS = 1_000;

export interface InvocableInventoryDisabledPolicy {
  isDisabled(ref: InstalledItemRef): boolean;
}

export class InvocableInventoryRefusalError extends Error {
  public readonly kind:
    | 'invalid_argument'
    | 'failed_precondition'
    | 'unavailable';
  public readonly code: CoreCatalogInvocableInventoryErrorCode;
  public readonly retryable: boolean;

  public constructor(
    kind: 'invalid_argument' | 'failed_precondition' | 'unavailable',
    code: CoreCatalogInvocableInventoryErrorCode,
    message: string,
    retryable = false,
  ) {
    super(message);
    this.name = 'InvocableInventoryRefusalError';
    this.kind = kind;
    this.code = code;
    this.retryable = retryable;
  }
}

export interface CoreInvocableInventoryHost {
  readonly store: InvocableInventoryStore;
  readonly buildCache: () => Promise<InvocableInventoryCacheRecord>;
  readonly readDisabledPolicy: (
    extraDisabledPluginRefs?: readonly {
      readonly marketplaceId: string;
      readonly pluginName: string;
    }[],
  ) => Promise<InvocableInventoryDisabledPolicy>;
  readonly checkInheritedFingerprint: () => Promise<string | null>;
  readonly resolveSelection: (
    params: CatalogInvocableInventoryResolveParams,
  ) => Promise<CatalogInvocableInventoryResolveResult>;
  /**
   * One chat's composer menu (`chatList`, CAN-9911) over this inventory's own
   * `load`; absent, the operation is declined.
   */
  readonly listForChat?: (
    params: CatalogInvocableInventoryChatListParams,
    load: (
      params: CatalogInvocableInventoryLoadParams,
    ) => Promise<CatalogInvocableInventoryLoadResult>,
  ) => Promise<CatalogInvocableInventoryChatListResult>;
  readonly resolveForChat?: (
    params: CatalogInvocableInventoryChatResolveParams,
    ops: {
      load: (
        params: CatalogInvocableInventoryLoadParams,
      ) => Promise<CatalogInvocableInventoryLoadResult>;
      resolve: (
        params: CatalogInvocableInventoryResolveParams,
      ) => Promise<CatalogInvocableInventoryResolveResult>;
      context: CanopyHandlerContext;
    },
  ) => Promise<CatalogInvocableInventoryChatResolveResult>;
  readonly now?: () => number;
  readonly logWarn?: (message: string, error: unknown) => void;
}

function asOperationError(
  error: unknown,
  logWarn?: (message: string, error: unknown) => void,
): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof InvocableInventoryRefusalError) {
    return new CanopyOperationError(
      {
        kind: error.kind,
        code: error.code,
        message: error.message,
        retry: error.retryable ? { kind: 'same_request' } : { kind: 'never' },
      },
      { cause: error },
    );
  }
  // Never echo raw filesystem or host exception messages onto the wire, as they
  // can contain absolute local host paths; retain full details in daemon logs.
  logWarn?.('Invocable inventory operation failed', error);
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.catalog.invocableInventory.unavailable',
      message: 'Invocable inventory operation is temporarily unavailable.',
      retry: { kind: 'same_request' },
    },
    { cause: error },
  );
}

function entryDisabled(
  entry: InvocableInventoryEntry,
  policy: InvocableInventoryDisabledPolicy,
): boolean {
  if (entry.enableRef.kind === 'none') return false;
  return policy.isDisabled(entry.enableRef);
}

export function createCoreInvocableInventoryHandlers(
  host: CoreInvocableInventoryHost,
): {
  readonly queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_INVOCABLE_INVENTORY_QUERY_DEFINITIONS
  >;
  readonly instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_INVOCABLE_INVENTORY_INSTRUCTION_DEFINITIONS
  >;
  readonly lifecycle: RuntimeService;
  readonly drain: () => Promise<void>;
} {
  const now = host.now ?? Date.now;
  let cachedInventory: InvocableInventoryCacheRecord | null | undefined;
  let initialLoadPromise: Promise<InvocableInventoryCacheRecord | null> | null =
    null;
  let cacheMarkedStale = false;
  let rebuildPromise: Promise<InvocableInventoryCacheRecord> | null = null;
  let rebuildFollowUpQueued = false;
  let inheritedRecheckPromise: Promise<void> | null = null;
  let lastInheritedCheckAt = 0;
  let closing = false;

  async function loadCached(): Promise<InvocableInventoryCacheRecord | null> {
    if (cachedInventory !== undefined) return cachedInventory;
    if (!initialLoadPromise) {
      initialLoadPromise = host.store
        .read()
        .then((loaded) => {
          // Only seed in-memory state if a concurrent refresh has not already
          // populated a newer cache record.
          if (cachedInventory === undefined) {
            cachedInventory = loaded;
            if (!loaded) {
              cacheMarkedStale = true;
            }
          }
          return cachedInventory;
        })
        .finally(() => {
          initialLoadPromise = null;
        });
    }
    return initialLoadPromise;
  }

  function markCacheStale(): void {
    cacheMarkedStale = true;
    if (rebuildPromise && !closing) {
      rebuildFollowUpQueued = true;
    }
  }

  function startBackgroundRebuild(
    reason: string,
  ): Promise<InvocableInventoryCacheRecord> {
    if (rebuildPromise) {
      if (cacheMarkedStale && !closing) {
        rebuildFollowUpQueued = true;
      }
      return rebuildPromise;
    }
    if (closing) {
      return Promise.reject(
        new InvocableInventoryRefusalError(
          'unavailable',
          'core.catalog.invocableInventory.unavailable',
          'Invocable inventory service is shutting down.',
          true,
        ),
      );
    }

    rebuildFollowUpQueued = false;
    const promise = (async (): Promise<InvocableInventoryCacheRecord> => {
      const nextCache = fitInvocableInventoryCache(await host.buildCache());
      if (closing) {
        return nextCache;
      }
      await host.store.write(nextCache);
      cachedInventory = nextCache;
      cacheMarkedStale = false;
      return nextCache;
    })()
      .catch((error: unknown) => {
        host.logWarn?.(
          `[InvocableInventory] Cache rebuild failed (${reason})`,
          error,
        );
        throw error;
      })
      .finally(() => {
        if (rebuildPromise === promise) {
          rebuildPromise = null;
        }
        if (rebuildFollowUpQueued && !closing) {
          rebuildFollowUpQueued = false;
          void startBackgroundRebuild('queued-followup').catch(() => {
            // Logged in startBackgroundRebuild.
          });
        }
      });

    rebuildPromise = promise;
    return promise;
  }

  function scheduleInheritedRecheck(
    cache: InvocableInventoryCacheRecord,
  ): boolean {
    if (closing || rebuildPromise) return false;
    if (inheritedRecheckPromise) return true;
    const currentNow = now();
    if (currentNow - lastInheritedCheckAt < INHERITED_RECHECK_INTERVAL_MS) {
      return false;
    }
    lastInheritedCheckAt = currentNow;
    const checkPromise = new Promise<void>((resolve) => {
      setImmediate(() => {
        if (closing) {
          resolve();
          return;
        }
        void host
          .checkInheritedFingerprint()
          .then((fingerprint) => {
            if (closing || fingerprint === null) return;
            if (fingerprint !== cache.inheritedFingerprint) {
              markCacheStale();
              return startBackgroundRebuild('inherited-cursor-changed').then(
                () => undefined,
                () => undefined,
              );
            }
            return undefined;
          })
          .catch(() => undefined)
          .finally(resolve);
      });
    }).finally(() => {
      if (inheritedRecheckPromise === checkPromise) {
        inheritedRecheckPromise = null;
      }
    });
    inheritedRecheckPromise = checkPromise;
    return true;
  }

  async function buildResponse(
    providerType: InvocableInventoryProvider | null,
    cache: InvocableInventoryCacheRecord | null,
    rebuilding: boolean,
    options?: {
      readonly includeDisabled?: boolean;
      readonly inheritedRecheckPending?: boolean;
      readonly extraDisabledPluginRefs?: readonly {
        readonly marketplaceId: string;
        readonly pluginName: string;
      }[];
    },
  ): Promise<CatalogInvocableInventoryLoadResult> {
    const providerEntries = cache
      ? providerType === null
        ? cache.entries
        : cache.entries.filter((entry) => entry.provider === providerType)
      : [];
    let entries: InvocableInventoryEntry[];
    if (options?.includeDisabled === true) {
      entries = providerEntries;
    } else {
      const policy = await host.readDisabledPolicy(
        options?.extraDisabledPluginRefs,
      );
      entries = providerEntries.filter(
        (entry) => !entryDisabled(entry, policy),
      );
    }
    return {
      entries,
      stale: !cache || cacheMarkedStale,
      rebuilding,
      ...(cache?.builtAt ? { builtAt: cache.builtAt } : {}),
      ...(cache?.inheritedFingerprint
        ? { inheritedFingerprint: cache.inheritedFingerprint }
        : {}),
      ...(options?.inheritedRecheckPending === true
        ? { inheritedRecheckPending: true }
        : {}),
    };
  }

  async function settleActiveRebuilds(): Promise<InvocableInventoryCacheRecord | null> {
    while (inheritedRecheckPromise || rebuildPromise) {
      if (inheritedRecheckPromise) {
        await inheritedRecheckPromise.catch(() => undefined);
      }
      if (rebuildPromise) {
        await rebuildPromise.catch(() => undefined);
      }
    }
    return loadCached();
  }

  async function drain(): Promise<void> {
    closing = true;
    rebuildFollowUpQueued = false;
    while (inheritedRecheckPromise || rebuildPromise) {
      if (inheritedRecheckPromise) {
        await inheritedRecheckPromise.catch(() => undefined);
      }
      if (rebuildPromise) {
        await rebuildPromise.catch(() => undefined);
      }
    }
    await host.store.drain();
  }

  const lifecycle: RuntimeService = {
    name: 'core.catalog.invocableInventory.lifecycle',
    plane: 'core',
    start: (): void => {
      closing = false;
    },
    stop: {
      4: drain,
    },
  };

  const handlers: ReturnType<typeof createCoreInvocableInventoryHandlers> = {
    lifecycle,
    drain,
    queries: {
      'core.catalog.invocableInventory.load': async (
        params: CatalogInvocableInventoryLoadParams,
      ): Promise<CatalogInvocableInventoryLoadResult> => {
        try {
          const cache = await loadCached();
          const allowBackgroundRebuild =
            params.allowBackgroundRebuild !== false;

          if (!cache) {
            if (!allowBackgroundRebuild) {
              return await buildResponse(
                params.providerType,
                null,
                rebuildPromise !== null,
                {
                  includeDisabled: params.includeDisabled,
                  extraDisabledPluginRefs: params.extraDisabledPluginRefs,
                },
              );
            }
            if (!rebuildPromise && !closing) {
              void startBackgroundRebuild('initial-load').catch(() => {
                // Logged in startBackgroundRebuild; caller observes rebuilding: true
                // and follows up via background catch-up.
              });
            }
            return await buildResponse(params.providerType, null, !closing, {
              includeDisabled: params.includeDisabled,
              extraDisabledPluginRefs: params.extraDisabledPluginRefs,
            });
          }

          if (allowBackgroundRebuild && cacheMarkedStale && !rebuildPromise) {
            void startBackgroundRebuild('stale-read').catch(() => {
              // Logged in startBackgroundRebuild; caller still receives cached entries.
            });
            return await buildResponse(params.providerType, cache, true, {
              includeDisabled: params.includeDisabled,
              extraDisabledPluginRefs: params.extraDisabledPluginRefs,
            });
          }

          let inheritedRecheckPending = false;
          if (
            allowBackgroundRebuild &&
            (params.providerType === null ||
              params.providerType === 'cursor' ||
              params.providerType === 'copilot' ||
              params.providerType === 'opencode')
          ) {
            inheritedRecheckPending = scheduleInheritedRecheck(cache);
          }

          return await buildResponse(
            params.providerType,
            cache,
            rebuildPromise !== null || rebuildFollowUpQueued,
            {
              includeDisabled: params.includeDisabled,
              inheritedRecheckPending,
              extraDisabledPluginRefs: params.extraDisabledPluginRefs,
            },
          );
        } catch (error) {
          throw asOperationError(error, host.logWarn);
        }
      },

      'core.catalog.invocableInventory.resolve': async (
        params: CatalogInvocableInventoryResolveParams,
      ): Promise<CatalogInvocableInventoryResolveResult> => {
        try {
          return await host.resolveSelection(params);
        } catch (error) {
          throw asOperationError(error, host.logWarn);
        }
      },

      'core.catalog.invocableInventory.chatList': async (
        params: CatalogInvocableInventoryChatListParams,
        context,
      ): Promise<CatalogInvocableInventoryChatListResult> => {
        if (!host.listForChat)
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            code: 'core.catalog.invocableInventory.unavailable',
            message: 'The chat inventory list is not served here.',
            retry: { kind: 'never' },
          });
        try {
          return await host.listForChat(params, async (load) =>
            handlers.queries['core.catalog.invocableInventory.load'](
              load,
              context,
            ),
          );
        } catch (error) {
          throw asOperationError(error, host.logWarn);
        }
      },

      'core.catalog.invocableInventory.chatResolve': async (
        params: CatalogInvocableInventoryChatResolveParams,
        context,
      ): Promise<CatalogInvocableInventoryChatResolveResult> => {
        if (!host.resolveForChat)
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            code: 'core.catalog.invocableInventory.unavailable',
            message: 'The chat inventory resolve is not served here.',
            retry: { kind: 'never' },
          });
        const { queries } = handlers;
        try {
          return await host.resolveForChat(params, {
            context,
            load: async (load) =>
              queries['core.catalog.invocableInventory.load'](load, context),
            resolve: async (resolve) =>
              queries['core.catalog.invocableInventory.resolve'](
                resolve,
                context,
              ),
          });
        } catch (error) {
          throw asOperationError(error, host.logWarn);
        }
      },
    },

    instructions: {
      'core.catalog.invocableInventory.refresh': async (
        params: CatalogInvocableInventoryRefreshParams,
      ): Promise<CatalogInvocableInventoryRefreshResult> => {
        try {
          const reason = params.reason ?? 'manual';
          const force = params.force !== false;
          let cache: InvocableInventoryCacheRecord | null;
          if (force) {
            markCacheStale();
            try {
              await startBackgroundRebuild(reason);
              cache = await settleActiveRebuilds();
            } catch {
              cache = await loadCached();
            }
          } else {
            if (inheritedRecheckPromise || rebuildPromise) {
              cache = await settleActiveRebuilds();
            } else {
              cache = await loadCached();
              if (!cache || cacheMarkedStale) {
                try {
                  await startBackgroundRebuild(reason);
                  cache = await settleActiveRebuilds();
                } catch {
                  cache = await loadCached();
                }
              }
            }
          }
          const response = await buildResponse(
            null,
            cache,
            rebuildPromise !== null || rebuildFollowUpQueued,
            {
              extraDisabledPluginRefs: params.extraDisabledPluginRefs,
            },
          );
          return {
            entries: response.entries,
            stale: response.stale,
            rebuilding: response.rebuilding,
            ...(response.builtAt ? { builtAt: response.builtAt } : {}),
            ...(response.inheritedFingerprint
              ? { inheritedFingerprint: response.inheritedFingerprint }
              : {}),
          };
        } catch (error) {
          throw asOperationError(error, host.logWarn);
        }
      },
    },
  };
  return handlers;
}

export function createCoreInvocableInventoryRuntime(
  host: CoreInvocableInventoryHost,
): {
  readonly module: RuntimeModule;
  readonly drain: () => Promise<void>;
} {
  const handlers = createCoreInvocableInventoryHandlers(host);
  return {
    module: defineRuntimeModule({
      name: 'core.catalog.invocableInventory',
      plane: 'core',
      services: [handlers.lifecycle],
      definitions: {
        queries: CORE_CATALOG_INVOCABLE_INVENTORY_QUERY_DEFINITIONS,
        instructions: CORE_CATALOG_INVOCABLE_INVENTORY_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: handlers.queries,
        instructions: handlers.instructions,
        streams: {},
      },
    }),
    drain: handlers.drain,
  };
}

export function createCoreInvocableInventoryModule(
  host: CoreInvocableInventoryHost,
): RuntimeModule {
  return createCoreInvocableInventoryRuntime(host).module;
}
