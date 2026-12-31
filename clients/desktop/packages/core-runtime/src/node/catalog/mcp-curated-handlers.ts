import type {
  CORE_CATALOG_MCP_CURATED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_CURATED_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_CURATED_STREAM_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS,
  CatalogMcpCuratedEventsItem,
  CatalogMcpCuratedListResult,
  CatalogMcpRemoteImageResolveParams,
  CatalogMcpRemoteImageResolveResult,
  CatalogRecommendedConnectorsDismissResult,
  CatalogRecommendedConnectorsListResult,
  CatalogRecommendedConnectorsUseHereParams,
  CatalogRecommendedConnectorsUseHereResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
  CanopyDispatcherStreamHandlerMap,
  CanopyHandlerContext,
} from '../../runtime/types';

type RecommendedListParams = Parameters<
  CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS
  >['core.catalog.recommendedConnectors.list']
>[0];
type RecommendedDismissParams = Parameters<
  CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS
  >['core.catalog.recommendedConnectors.dismiss']
>[0];

export interface CoreCatalogMcpCuratedEventHub {
  emit(event: CatalogMcpCuratedEventsItem): void;
  subscribe(listener: (event: CatalogMcpCuratedEventsItem) => void): () => void;
}

export function createCoreCatalogMcpCuratedEventHub(): CoreCatalogMcpCuratedEventHub {
  const listeners = new Set<(event: CatalogMcpCuratedEventsItem) => void>();
  return {
    emit(event): void {
      for (const listener of Array.from(listeners)) {
        try {
          listener(event);
        } catch {
          // A failing listener never blocks delivery to other subscribers.
        }
      }
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}

export interface CoreCatalogMcpCuratedHost {
  listCurated(): Promise<CatalogMcpCuratedListResult>;
  refreshCurated(): Promise<CatalogMcpCuratedListResult>;
  resolveRemoteImage(
    params: CatalogMcpRemoteImageResolveParams,
  ): Promise<CatalogMcpRemoteImageResolveResult>;
  listRecommendedConnectors(
    params: RecommendedListParams,
    context: CanopyHandlerContext,
  ): Promise<CatalogRecommendedConnectorsListResult>;
  dismissRecommendedConnector(
    params: RecommendedDismissParams,
    context: CanopyHandlerContext,
  ): Promise<CatalogRecommendedConnectorsDismissResult>;
  useRecommendedConnectorHere(
    params: CatalogRecommendedConnectorsUseHereParams,
    context: CanopyHandlerContext,
  ): Promise<CatalogRecommendedConnectorsUseHereResult>;
  readonly events: CoreCatalogMcpCuratedEventHub;
}

type CombinedCuratedQueries =
  typeof CORE_CATALOG_MCP_CURATED_QUERY_DEFINITIONS &
    Pick<
      typeof CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS,
      'core.catalog.recommendedConnectors.list'
    >;

type CombinedCuratedInstructions =
  typeof CORE_CATALOG_MCP_CURATED_INSTRUCTION_DEFINITIONS &
    Pick<
      typeof CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS,
      'core.catalog.recommendedConnectors.dismiss'
    >;

export function createCoreCatalogMcpCuratedHandlers(
  host: CoreCatalogMcpCuratedHost,
): {
  queries: CanopyDispatcherHandlerMap<CombinedCuratedQueries>;
  instructions: CanopyDispatcherInstructionHandlerMap<CombinedCuratedInstructions>;
  streams: CanopyDispatcherStreamHandlerMap<
    typeof CORE_CATALOG_MCP_CURATED_STREAM_DEFINITIONS
  >;
} {
  return {
    queries: {
      'core.catalog.mcpServer.curated.list': async () => {
        try {
          return await host.listCurated();
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.catalog.mcpServer.curatedUnavailable',
            message: 'Curated MCP server catalog is unavailable.',
            retry: { kind: 'same_request' },
          });
        }
      },
      'core.catalog.mcpServer.remoteImage.resolve': async (params) => {
        try {
          return await host.resolveRemoteImage(params);
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.catalog.mcpServer.curatedUnavailable',
            message: 'Remote image resolution is unavailable.',
            retry: { kind: 'same_request' },
          });
        }
      },
      'core.catalog.recommendedConnectors.list': (params, context) =>
        host.listRecommendedConnectors(params, context),
    },
    instructions: {
      'core.catalog.mcpServer.curated.refresh': async () => {
        try {
          const catalog = await host.refreshCurated();
          host.events.emit({ kind: 'curatedRefreshed' });
          return catalog;
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.catalog.mcpServer.curatedUnavailable',
            message: 'Curated MCP server catalog refresh failed.',
            retry: { kind: 'same_request' },
          });
        }
      },
      'core.catalog.recommendedConnectors.dismiss': (params, context) =>
        host.dismissRecommendedConnector(params, context),
      'core.catalog.recommendedConnectors.useHere': (params, context) =>
        host.useRecommendedConnectorHere(params, context),
    },
    streams: {
      'core.catalog.mcpServer.curated.events': (
        _params,
        _context,
        sink,
      ): Promise<() => void> => {
        const unsubscribe = host.events.subscribe((event) => {
          if (sink.emit(event) === null) unsubscribe();
        });
        return Promise.resolve(unsubscribe);
      },
    },
  };
}
