import {
  normalizeAiGatewayCatalogServerOrigin,
  readAiGatewayModelCatalogCache,
} from '@canopy/core-runtime/node/model-gateway-catalog/cache';
import { getAiGatewayModelCatalogCacheFilePath } from '@canopy/execution-engine/canopy-paths';
import type { AiGatewayModelCatalogResponse } from '@canopy/protocol/ai-gateway-models';
import type { CoreModelGatewayCatalogState } from '@canopy/protocol/canopy-core';
import type { AiGatewayCatalogStatus } from '@canopy/desktop-shared/types';
import type {
  followGatewayCatalogOnDaemon,
  getGatewayCatalogOnDaemon,
  retryGatewayCatalogOnDaemon,
} from '../models/daemon-model-gateway-catalog-route';
import { logMainProcessWarn } from '../lib/main-process-logging';

/** The daemon route, injectable for tests. */
export interface AiGatewayCatalogDaemonRoute {
  follow: typeof followGatewayCatalogOnDaemon;
  get: typeof getGatewayCatalogOnDaemon;
  retry: typeof retryGatewayCatalogOnDaemon;
}

/**
 * How soon main applies again a catalog it failed to apply (the deleted
 * in-process service's failure backoff). This only re-applies the catalog
 * main already holds: it never fetches or writes, so the daemon keeps the
 * only refresh timer.
 */
const REAPPLY_DELAYS_MS = [60_000, 120_000, 240_000, 480_000, 900_000];

/**
 * Process-wide projection of the AI Gateway catalog service for the model
 * registry snapshot and the renderer retry request. `undefined` means no
 * catalog service is running (for example, no cloud origin is configured), so
 * no fetch is ever attempted and the renderer must not report a failure.
 */
let currentStatus: AiGatewayCatalogStatus | undefined;
let retryHandler: (() => Promise<void>) | undefined;

export function getAiGatewayCatalogStatus():
  | AiGatewayCatalogStatus
  | undefined {
  return currentStatus;
}

/** Returns true when the stored status changed. */
export function setAiGatewayCatalogStatus(
  status: AiGatewayCatalogStatus | undefined,
): boolean {
  if (currentStatus === status) return false;
  currentStatus = status;
  return true;
}

export function setAiGatewayCatalogRetryHandler(
  handler: (() => Promise<void>) | undefined,
): void {
  retryHandler = handler;
}

/** Retry the catalog fetch now; a no-op when no catalog service is running. */
export async function retryAiGatewayModelCatalog(): Promise<void> {
  await retryHandler?.();
}

export interface AiGatewayModelCatalogFollower {
  /** One read-only cache read, before persisted model preferences validate. */
  hydrate(): Promise<void>;
  /** Follows the daemon's catalog state for as long as main runs. */
  start(): void;
  /** The picker's Retry, sent to the daemon. Resolves (never rejects). */
  retry(): Promise<void>;
  /** `undefined`: the build has no catalog route, so no failure is shown. */
  getStatus(): AiGatewayCatalogStatus | undefined;
  dispose(): void;
}

/**
 * Electron main's read side of the AI Gateway model catalog (CAN-9909).
 * core-daemon owns the refresh and the cache file; main reads the cache once
 * at startup without a lock or a write, then applies each catalog the daemon
 * publishes. Main never fetches and keeps no refresh timer. A catalog main applied
 * keeps the status `ready`, as before; with none, a daemon that can't be
 * reached reads as `failed` so the picker offers Retry.
 */
export function createAiGatewayModelCatalogFollower(options: {
  serverOrigin: string;
  brandApiNamespace: string;
  onCatalog: (catalog: AiGatewayModelCatalogResponse) => void | Promise<void>;
  /** Called whenever the status changes. */
  onStatus?: (status: AiGatewayCatalogStatus | undefined) => void;
  cacheFilePath?: string;
  route: AiGatewayCatalogDaemonRoute;
}): AiGatewayModelCatalogFollower {
  const { route } = options;
  let status: AiGatewayCatalogStatus | undefined = 'loading';
  let disposed = false;
  let stopFollowing: (() => void) | undefined;
  let lastInstance: string | undefined;
  let lastRevision = -1;
  /** The catalog main last applied, by content: the same one never re-applies. */
  let appliedKey: string | undefined;
  /** A catalog the daemon sent that main failed to apply; Retry applies it. */
  let pending: AiGatewayModelCatalogResponse | undefined;
  /** The build has no catalog route on the daemon: no status, ever. */
  let unconfigured = false;
  /** The daemon serves another server's catalog: none of it applies. */
  let foreignSource = false;
  let applying: Promise<void> = Promise.resolve();
  let retrying: Promise<void> | undefined;
  let reapplyTimer: ReturnType<typeof setTimeout> | undefined;
  let reapplyIndex = 0;
  const expectedSource = ((): {
    serverOrigin: string;
    brandApiNamespace: string;
  } | null => {
    try {
      return {
        serverOrigin: normalizeAiGatewayCatalogServerOrigin(
          options.serverOrigin,
        ),
        brandApiNamespace: options.brandApiNamespace,
      };
    } catch {
      return null;
    }
  })();

  const isReady = (): boolean => status === 'ready';

  const setStatus = (next: AiGatewayCatalogStatus | undefined): void => {
    if (status === 'ready' || status === next || disposed) return;
    status = next;
    options.onStatus?.(next);
  };

  const applyCatalog = async (
    catalog: AiGatewayModelCatalogResponse,
  ): Promise<void> => {
    const key = JSON.stringify(catalog);
    if (key === appliedKey) {
      pending = undefined;
      setStatus('ready');
      return;
    }
    try {
      await options.onCatalog(catalog);
    } catch (error) {
      // The registry can change before downstream refreshes fail. Even
      // a return to the last successful catalog must reinstall it.
      appliedKey = undefined;
      pending = catalog;
      logMainProcessWarn('Failed to apply the AI Gateway model catalog', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      setStatus('failed');
      scheduleReapply();
      return;
    }
    appliedKey = key;
    pending = undefined;
    reapplyIndex = 0;
    if (reapplyTimer) clearTimeout(reapplyTimer);
    reapplyTimer = undefined;
    setStatus('ready');
  };

  /** Applies the kept catalog in turn with the states, if one is still kept. */
  const applyPending = (): Promise<void> => {
    applying = applying.then(async () => {
      if (!disposed && pending) await applyCatalog(pending);
    });
    return applying;
  };

  function scheduleReapply(): void {
    if (disposed || reapplyTimer) return;
    const delay =
      REAPPLY_DELAYS_MS[Math.min(reapplyIndex, REAPPLY_DELAYS_MS.length - 1)] ??
      900_000;
    reapplyIndex += 1;
    reapplyTimer = setTimeout(() => {
      reapplyTimer = undefined;
      void applyPending();
    }, delay);
    reapplyTimer.unref?.();
  }

  /**
   * A stream `item` applies only when it is newer than the last state seen
   * from the same daemon run. A `snapshot` (a get or Retry answer) is read
   * after the stream attached, so it may repeat the last revision and still
   * resyncs the status main set on its own when the daemon was unreachable.
   */
  const applyState = async (
    state: CoreModelGatewayCatalogState,
    kind: 'item' | 'snapshot',
  ): Promise<void> => {
    if (disposed) return;
    const sameInstance = state.instance === lastInstance;
    if (
      sameInstance &&
      (kind === 'item'
        ? state.revision <= lastRevision
        : state.revision < lastRevision)
    )
      return;
    lastInstance = state.instance;
    lastRevision = state.revision;
    if (
      state.source &&
      (!expectedSource ||
        state.source.serverOrigin !== expectedSource.serverOrigin ||
        state.source.brandApiNamespace !== expectedSource.brandApiNamespace)
    ) {
      // A daemon from another build or Cloud setting (a development run
      // that changed CANOPY_CLOUD_BASE_URL): its catalog is not this one.
      if (!foreignSource)
        logMainProcessWarn(
          'The background service serves the AI Gateway model catalog of another server; it is not applied',
        );
      foreignSource = true;
      setStatus(undefined);
      return;
    }
    if (state.catalog) {
      await applyCatalog(state.catalog);
      return;
    }
    if (state.status === 'unconfigured') {
      // Main has a Cloud origin but the daemon's build has none (a
      // development run without CANOPY_CLOUD_BASE_URL): say so once.
      if (!unconfigured)
        logMainProcessWarn(
          'The background service has no Cloud endpoint, so the AI Gateway model catalog is not refreshed',
        );
      unconfigured = true;
      setStatus(undefined);
      return;
    }
    // `ready` without a catalog cannot happen; never claim it.
    if (state.status !== 'ready') setStatus(state.status);
  };

  /** States apply one at a time, in arrival order. */
  const enqueue = (
    state: CoreModelGatewayCatalogState,
    kind: 'item' | 'snapshot',
  ): Promise<void> => {
    applying = applying.then(() => applyState(state, kind));
    return applying;
  };

  const unavailable = (): void => {
    if (!unconfigured && !foreignSource) setStatus('failed');
  };

  const readSnapshot = async (): Promise<void> => {
    try {
      await enqueue(await route.get(expectedSource), 'snapshot');
    } catch {
      unavailable();
    }
  };

  return {
    async hydrate(): Promise<void> {
      const state = await readAiGatewayModelCatalogCache({
        cacheFilePath:
          options.cacheFilePath ?? getAiGatewayModelCatalogCacheFilePath(),
        serverOrigin: options.serverOrigin,
        brandApiNamespace: options.brandApiNamespace,
      });
      if (state.entry) await applyCatalog(state.entry.catalog);
    },
    start(): void {
      if (disposed || stopFollowing) return;
      stopFollowing = route.follow(
        {
          onItem: (item) => void enqueue(item, 'item'),
          onAttached: () => void readSnapshot(),
          onUnavailable: unavailable,
        },
        expectedSource,
      );
    },
    retry(): Promise<void> {
      if (disposed || isReady()) return Promise.resolve();
      // Concurrent Retries (several windows, Remote Control) share one.
      retrying ??= (async (): Promise<void> => {
        // A catalog main failed to apply is applied in turn with the
        // states, so a newer one that applied meanwhile is never replaced.
        if (pending) {
          await applyPending();
          if (isReady()) return;
        }
        try {
          const answer = await route.retry(expectedSource);
          // The answer carries no catalog; read it when one is waiting.
          await enqueue(
            {
              instance: answer.instance,
              source: answer.source,
              revision: answer.revision,
              status: answer.status,
              catalogRevision: answer.catalogRevision,
              catalog: null,
            },
            'snapshot',
          );
        } catch {
          unavailable();
          return;
        }
        if (!isReady()) await readSnapshot();
      })().finally(() => {
        retrying = undefined;
      });
      return retrying;
    },
    getStatus(): AiGatewayCatalogStatus | undefined {
      return status;
    },
    dispose(): void {
      disposed = true;
      if (reapplyTimer) clearTimeout(reapplyTimer);
      reapplyTimer = undefined;
      stopFollowing?.();
      stopFollowing = undefined;
    },
  };
}
