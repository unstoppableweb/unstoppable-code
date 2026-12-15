import { join } from 'node:path';
import {
  AI_GATEWAY_MODEL_CATALOG_TTL_MS,
  normalizeAiGatewayCatalogServerOrigin,
  readAiGatewayModelCatalogCache,
  refreshAiGatewayModelCatalog,
} from '@canopy/core-runtime/node/model-gateway-catalog/store';
import type { DaemonCloudEndpoint } from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  createCoreModelGatewayCatalogModule,
  type CoreModelGatewayCatalogModule,
} from '@canopy/core-runtime/node/model-gateway-catalog';

/*
 * CAN-9909: the daemon owns the AI Gateway model catalog refresh (TTL timer,
 * backoff, Retry) and is the desktop's one writer of the shared catalog
 * cache. The fetch is the build's public, credential-free catalog route, as
 * the curated blueprint catalog uses the same endpoint without Cloud account
 * activation. Electron main follows `core.model.gatewayCatalog.events`; the
 * desktop CLI keeps its own refresh behind the same cross-process lock.
 */

/** The same path as execution-engine `getAiGatewayModelCatalogCacheFilePath`. */
export function daemonGatewayCatalogCacheFilePath(dataRoot: string): string {
  return join(dataRoot, '.cache', 'model-catalog', 'ai-gateway-v1.json');
}

/**
 * The catalog fetch on the configured server only: a redirect is refused,
 * never followed to another origin (a self-host build's server may not hand
 * the daemon to a third party), and no credential is ever attached.
 */
function sameOriginFetch(fetcher: typeof fetch): typeof fetch {
  return (input, init) => fetcher(input, { ...init, redirect: 'error' });
}

export function createDaemonModelGatewayCatalog(options: {
  readonly dataRoot: string;
  readonly cloud: DaemonCloudEndpoint | null;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}): CoreModelGatewayCatalogModule {
  const cloud = options.cloud;
  const cacheFilePath = daemonGatewayCatalogCacheFilePath(options.dataRoot);
  return createCoreModelGatewayCatalogModule({
    store: cloud
      ? {
          source: {
            serverOrigin: normalizeAiGatewayCatalogServerOrigin(cloud.baseUrl),
            brandApiNamespace: cloud.apiNamespace,
          },
          ttlMs: AI_GATEWAY_MODEL_CATALOG_TTL_MS,
          read: () =>
            readAiGatewayModelCatalogCache({
              cacheFilePath,
              serverOrigin: cloud.baseUrl,
              brandApiNamespace: cloud.apiNamespace,
              ...(options.now ? { now: options.now } : {}),
            }),
          refresh: (signal) =>
            refreshAiGatewayModelCatalog({
              cacheFilePath,
              serverOrigin: cloud.baseUrl,
              brandApiNamespace: cloud.apiNamespace,
              signal,
              fetchFn: sameOriginFetch(options.fetch ?? globalThis.fetch),
              ...(options.now ? { now: options.now } : {}),
            }),
        }
      : null,
    ...(options.now ? { now: options.now } : {}),
  });
}
