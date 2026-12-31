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

export interface AiGatewayCatalogDaemonRoute {
  follow: typeof followGatewayCatalogOnDaemon;
  get: typeof getGatewayCatalogOnDaemon;
  retry: typeof retryGatewayCatalogOnDaemon;
}

const REAPPLY_DELAYS_MS = [60_000, 120_000, 240_000, 480_000, 900_000];

let currentStatus: AiGatewayCatalogStatus | undefined;
let retryHandler: (() => Promise<void>) | undefined;

export function getAiGatewayCatalogStatus():
  | AiGatewayCatalogStatus
  | undefined {
  return currentStatus;
}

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

export async function retryAiGatewayModelCatalog(): Promise<void> {
  await retryHandler?.();
}

export interface AiGatewayModelCatalogFollower {
  hydrate(): Promise<void>;
  start(): void;
  retry(): Promise<void>;
  getStatus(): AiGatewayCatalogStatus | undefined;
  dispose(): void;
}

export function createAiGatewayModelCatalogFollower(options: {
  serverOrigin: string;
  brandApiNamespace: string;
  onCatalog: (catalog: AiGatewayModelCatalogResponse) => void | Promise<void>;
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
  let appliedKey: string | undefined;
  let pending: AiGatewayModelCatalogResponse | undefined;
  let unconfigured = false;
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
      if (!unconfigured)
        logMainProcessWarn(
          'The background service has no Cloud endpoint, so the AI Gateway model catalog is not refreshed',
        );
      unconfigured = true;
      setStatus(undefined);
      return;
    }
    if (state.status !== 'ready') setStatus(state.status);
  };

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
      retrying ??= (async (): Promise<void> => {
        if (pending) {
          await applyPending();
          if (isReady()) return;
        }
        try {
          const answer = await route.retry(expectedSource);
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
