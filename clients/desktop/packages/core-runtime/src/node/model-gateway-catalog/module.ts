import { randomUUID } from 'node:crypto';
import {
  CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS,
  CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS,
  type CoreModelGatewayCatalogState,
  type CoreModelGatewayCatalogSource,
} from '@canopy/protocol/canopy-core';
import type { AiGatewayModelCatalogResponse } from '@canopy/protocol/ai-gateway-models';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  createGatewayCatalogService,
  type GatewayCatalogService,
  type GatewayCatalogStore,
} from './service';

export interface CoreModelGatewayCatalogModuleOptions {
  readonly store: GatewayCatalogStore | null;
  readonly now?: () => number;
}

export interface CoreModelGatewayCatalogModule {
  readonly module: RuntimeModule;
  peekService(): GatewayCatalogService | undefined;
}

export function createCoreModelGatewayCatalogModule(
  options: CoreModelGatewayCatalogModuleOptions,
): CoreModelGatewayCatalogModule {
  const instance = randomUUID();
  const listeners = new Set<(state: CoreModelGatewayCatalogState) => void>();
  let revision = 0;
  let catalogRevision = 0;
  let catalog: AiGatewayModelCatalogResponse | null = null;
  let service: GatewayCatalogService | undefined;
  let stopped = false;

  const source = options.store
    ? {
        serverOrigin: options.store.source.serverOrigin,
        brandApiNamespace: options.store.source.brandApiNamespace,
      }
    : null;
  const state = (): CoreModelGatewayCatalogState => ({
    instance,
    source,
    revision,
    status: options.store
      ? (service?.getStatus() ?? 'loading')
      : 'unconfigured',
    catalogRevision,
    catalog,
  });

  const publish = (): void => {
    revision += 1;
    const next = state();
    for (const listener of Array.from(listeners)) {
      try {
        listener(next);
      } catch {}
    }
  };

  const stopUnlessFollowed = (): void => {
    if (listeners.size > 0) return;
    service?.dispose();
    service = undefined;
  };

  const ensureStarted = async (
    expected: CoreModelGatewayCatalogSource | null,
  ): Promise<GatewayCatalogService | undefined> => {
    if (!options.store || stopped) return;
    if (
      !expected ||
      expected.serverOrigin !== source?.serverOrigin ||
      expected.brandApiNamespace !== source.brandApiNamespace
    ) {
      service?.dispose();
      service = undefined;
      return;
    }
    if (!service) {
      service = createGatewayCatalogService({
        store: options.store,
        onCatalog: (next) => {
          catalog = next;
          catalogRevision += 1;
          publish();
        },
        onStatus: () => publish(),
        ...(options.now ? { now: options.now } : {}),
      });
    }
    const current = service;
    await current.start();
    return current;
  };

  const module = defineRuntimeModule({
    name: 'core.model.gatewayCatalog',
    plane: 'core',
    services: [
      {
        name: 'core.model.gatewayCatalog',
        plane: 'core',
        stop: {
          4: (): Promise<void> => {
            stopped = true;
            listeners.clear();
            service?.dispose();
            return Promise.resolve();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS,
      instructions: CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS,
      streams: CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.model.gatewayCatalog.get': async ({ expectedSource }) => {
          await ensureStarted(expectedSource);
          const current = state();
          stopUnlessFollowed();
          return current;
        },
      },
      instructions: {
        'core.model.gatewayCatalog.retry': async ({ expectedSource }) => {
          const currentService = await ensureStarted(expectedSource);
          await currentService?.retry();
          const current = state();
          stopUnlessFollowed();
          return {
            instance: current.instance,
            source: current.source,
            revision: current.revision,
            status: current.status,
            catalogRevision: current.catalogRevision,
          };
        },
      },
      streams: {
        'core.model.gatewayCatalog.events': (
          { expectedSource },
          _context,
          sink,
        ): Promise<(() => void) | void> => {
          const remove = (): void => {
            if (listeners.delete(listener)) stopUnlessFollowed();
          };
          const listener = (item: CoreModelGatewayCatalogState): void => {
            if (sink.emit(item) === null) remove();
          };
          listeners.add(listener);
          void ensureStarted(expectedSource);
          return Promise.resolve(remove);
        },
      },
    },
  });

  return { module, peekService: () => service };
}
