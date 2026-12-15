import type { AiGatewayModelCatalogResponse } from '@canopy/protocol/ai-gateway-models';

/** The picker's catalog states; `ready` is sticky once a catalog applied. */
export type GatewayCatalogServiceStatus = 'loading' | 'ready' | 'failed';

/** The shared cache file as read (desktop-shared `readAiGatewayModelCatalogCache`). */
export interface GatewayCatalogCacheRead {
  readonly entry?: {
    readonly fetchedAt: string;
    readonly catalog: AiGatewayModelCatalogResponse;
  };
  readonly freshness: 'fresh' | 'stale' | 'missing';
}

/** One locked refresh (desktop-shared `refreshAiGatewayModelCatalog`). */
export type GatewayCatalogRefreshResult =
  | {
      readonly status: 'updated' | 'not-modified';
      readonly cache: { readonly catalog: AiGatewayModelCatalogResponse };
    }
  | { readonly status: 'busy' }
  | { readonly status: 'failed'; readonly error: unknown };

/** What the host supplies: the shared cache's reader and locked writer. */
export interface GatewayCatalogStore {
  /** The server (URL origin) and brand namespace the store fetches from. */
  readonly source: {
    readonly serverOrigin: string;
    readonly brandApiNamespace: string;
  };
  /** How long a fetched catalog stays fresh. */
  readonly ttlMs: number;
  read(): Promise<GatewayCatalogCacheRead>;
  refresh(signal: AbortSignal): Promise<GatewayCatalogRefreshResult>;
}

const RETRY_DELAYS_MS = [60_000, 120_000, 240_000, 480_000, 900_000];
/** Another process holds the refresh lock; no attempt failed yet. */
const BUSY_DELAY_MS = 60_000;

export interface GatewayCatalogService {
  /** Reads the cache, then fetches when it is not fresh. Runs once. */
  start(): Promise<void>;
  /**
   * Attempt a fetch now, resetting the retry backoff. Joins an attempt that
   * is already in flight. Resolves (never rejects) when the attempt finishes.
   * A loaded catalog keeps its TTL and backoff.
   */
  retry(): Promise<void>;
  getStatus(): GatewayCatalogServiceStatus;
  dispose(): void;
}

/**
 * The AI Gateway model catalog refresh (CAN-9909): moved unchanged from
 * Electron main's in-process service, so the TTL (15 min), the failure
 * backoff (1 to 15 min), the busy-lock wait and the sticky `ready` behave
 * as before. One instance per process; the shared cache file is written
 * only through the store's locked refresh.
 */
export function createGatewayCatalogService(options: {
  store: GatewayCatalogStore;
  onCatalog: (catalog: AiGatewayModelCatalogResponse) => void;
  onStatus: (status: GatewayCatalogServiceStatus) => void;
  now?: () => number;
}): GatewayCatalogService {
  const now = options.now ?? Date.now;
  const ttlMs = options.store.ttlMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let refreshPromise: Promise<void> | undefined;
  let startPromise: Promise<void> | undefined;
  let retryIndex = 0;
  let disposed = false;
  let status: GatewayCatalogServiceStatus = 'loading';

  const setStatus = (next: GatewayCatalogServiceStatus): void => {
    if (status === 'ready' || status === next || disposed) return;
    status = next;
    options.onStatus(next);
  };

  const schedule = (delay: number): void => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void refresh(), delay);
    timer.unref?.();
  };

  const scheduleRetry = (): void => {
    const delay =
      RETRY_DELAYS_MS[Math.min(retryIndex, RETRY_DELAYS_MS.length - 1)] ??
      ttlMs;
    retryIndex += 1;
    schedule(delay);
  };

  const refresh = async (): Promise<void> => {
    if (disposed || refreshPromise) return refreshPromise;
    refreshPromise = (async (): Promise<void> => {
      setStatus('loading');
      controller = new AbortController();
      let result: GatewayCatalogRefreshResult;
      try {
        result = await options.store.refresh(controller.signal);
      } catch (error) {
        result = { status: 'failed', error };
      }
      controller = undefined;
      if (disposed) return;
      if (result.status === 'updated' || result.status === 'not-modified') {
        options.onCatalog(result.cache.catalog);
        setStatus('ready');
        retryIndex = 0;
        schedule(ttlMs);
        return;
      }
      if (result.status === 'busy') {
        schedule(BUSY_DELAY_MS);
        return;
      }
      setStatus('failed');
      scheduleRetry();
    })().finally(() => {
      refreshPromise = undefined;
    });
    return refreshPromise;
  };

  const start = async (): Promise<void> => {
    const state = await options.store.read();
    if (disposed) return;
    if (state.entry) {
      options.onCatalog(state.entry.catalog);
      setStatus('ready');
    }
    if (state.entry && state.freshness === 'fresh') {
      schedule(Math.max(0, Date.parse(state.entry.fetchedAt) + ttlMs - now()));
      return;
    }
    void refresh();
  };

  return {
    start(): Promise<void> {
      startPromise ??= start().catch(() => {
        // An unreadable cache reads as missing; never reject a caller.
        void refresh();
      });
      return startPromise;
    },
    async retry(): Promise<void> {
      if (disposed || status === 'ready') return;
      if (!refreshPromise) {
        retryIndex = 0;
        if (timer) clearTimeout(timer);
        timer = undefined;
      }
      await refresh();
    },
    getStatus(): GatewayCatalogServiceStatus {
      return status;
    },
    dispose(): void {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      controller?.abort();
      controller = undefined;
    },
  };
}
