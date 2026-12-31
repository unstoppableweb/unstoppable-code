import { join } from 'node:path';
import {
  AI_GATEWAY_MODEL_CATALOG_TTL_MS,
  normalizeAiGatewayCatalogServerOrigin,
  readAiGatewayModelCatalogCache,
  refreshAiGatewayModelCatalog,
} from '@canopy/core-runtime/node/model-gateway-catalog/store';
import type { AiGatewayModelCatalogResponse } from '@canopy/protocol/ai-gateway-models';
import type { DaemonCloudEndpoint } from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  createCoreModelGatewayCatalogModule,
  type CoreModelGatewayCatalogModule,
} from '@canopy/core-runtime/node/model-gateway-catalog';

export function daemonGatewayCatalogCacheFilePath(dataRoot: string): string {
  return join(dataRoot, '.cache', 'model-catalog', 'ai-gateway-v1.json');
}

function sameOriginFetch(fetcher: typeof fetch): typeof fetch {
  return (input, init) => fetcher(input, { ...init, redirect: 'error' });
}

export async function readDaemonGatewayCatalog(options: {
  readonly dataRoot: string;
  readonly cloud: DaemonCloudEndpoint | null;
}): Promise<AiGatewayModelCatalogResponse | null> {
  const { cloud, dataRoot } = options;
  if (!cloud) return null;
  const { entry } = await readAiGatewayModelCatalogCache({
    cacheFilePath: daemonGatewayCatalogCacheFilePath(dataRoot),
    serverOrigin: cloud.baseUrl,
    brandApiNamespace: cloud.apiNamespace,
  });
  return entry?.catalog ?? null;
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
