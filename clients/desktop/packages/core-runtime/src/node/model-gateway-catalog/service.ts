import type { AiGatewayModelCatalogResponse } from '@canopy/protocol/ai-gateway-models';

export type GatewayCatalogServiceStatus = 'loading' | 'ready' | 'failed';

export interface GatewayCatalogCacheRead {
  readonly entry?: {
    readonly fetchedAt: string;
    readonly catalog: AiGatewayModelCatalogResponse;
  };
  readonly freshness: 'fresh' | 'stale' | 'missing';
}

export type GatewayCatalogRefreshResult =
  | {
      readonly status: 'updated' | 'not-modified';
      readonly cache: { readonly catalog: AiGatewayModelCatalogResponse };
    }
  | { readonly status: 'busy' }
  | { readonly status: 'failed'; readonly error: unknown };

export interface GatewayCatalogStore {
  readonly source: {
    readonly serverOrigin: string;
    readonly brandApiNamespace: string;
  };
  readonly ttlMs: number;
  read(): Promise<GatewayCatalogCacheRead>;
  refresh(signal: AbortSignal): Promise<GatewayCatalogRefreshResult>;
}

const RETRY_DELAYS_MS = [60_000, 120_000, 240_000, 480_000, 900_000];
const BUSY_DELAY_MS = 60_000;

export interface GatewayCatalogService {
  start(): Promise<void>;
  retry(): Promise<void>;
  getStatus(): GatewayCatalogServiceStatus;
  dispose(): void;
}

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
