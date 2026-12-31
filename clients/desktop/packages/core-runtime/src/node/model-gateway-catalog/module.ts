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

// ---------------------------------------------------------------------------
// `core.model.gatewayCatalog.*` (CAN-9909): the core daemon owns the AI
// Gateway model catalog refresh and is the desktop's one writer of the
// shared catalog cache. Electron main follows the events and applies each
// catalog to its registry; it never fetches or writes the cache itself.
// ---------------------------------------------------------------------------

export interface CoreModelGatewayCatalogModuleOptions {
  /**
   * The shared `<data>/.cache/model-catalog/ai-gateway-v1.json` on the
   * build's public, credential-free catalog route. Null when the build has
   * no Cloud endpoint: the state is `unconfigured` and nothing is fetched.
   */
  readonly store: GatewayCatalogStore | null;
  readonly now?: () => number;
}

export interface CoreModelGatewayCatalogModule {
  readonly module: RuntimeModule;
  /** Test seam: the service, created on first use. */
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
      } catch {
        // A failing stream listener must never block sibling subscribers.
      }
    }
  };

  /**
   * The refresh lives only while main follows the stream: once the last
   * stream closes (Desktop quit or stopped), the in-flight fetch is aborted
   * and no timer is left, so a daemon another client keeps alive never
   * contacts a previous origin (CAN-9905).
   */
  const stopUnlessFollowed = (): void => {
    if (listeners.size > 0) return;
    service?.dispose();
    service = undefined;
  };

  /**
   * The service starts on the first call from main (the grant holder), so a
   * daemon no desktop asked about the catalog never fetches it.
   */
  const ensureStarted = async (
    expected: CoreModelGatewayCatalogSource | null,
  ): Promise<GatewayCatalogService | undefined> => {
    if (!options.store || stopped) return;
    // A development desktop can attach to a daemon from a previous run.
    // The caller can veto this build's endpoint, never choose another.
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
          // The answer leaves the catalog out; main reads `get` if it needs it.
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
