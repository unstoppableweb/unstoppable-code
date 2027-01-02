import {
  canopyCancelledError,
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CatalogMutationRuns,
  createCoreCatalogHandlers,
  type CoreCatalogHost,
} from '@canopy/core-runtime/node/catalog';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import {
  CORE_CATALOG_PLUGIN_WRITE_GRANTS,
  CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { DaemonCatalogSourceHost } from './marketplace-add-host';

const UPSERT = 'core.catalog.source.upsert' as const;
const DELETE = 'core.catalog.source.delete' as const;
const REFRESH = 'core.catalog.source.refresh' as const;

function declined(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      'This catalog source change runs in the desktop app. Nothing was written yet.',
    retry: { kind: 'never' },
  });
}

function refreshCliUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.refreshUnavailable',
    message: 'No source could be refreshed.',
    retry: { kind: 'never' },
  });
}

const isDecline = (error: unknown): error is CanopyOperationError =>
  error instanceof CanopyOperationError &&
  error.payload.kind === 'capability_unavailable';

const notHere = (): never => {
  throw declined();
};

export function createDaemonCatalogSourceWrites(options: {
  host: DaemonCatalogSourceHost;
  operations: OperationServicePort;
}): RuntimeModule {
  const { host } = options;
  const runs = new CatalogMutationRuns({ ...options, ownerRegistered: true });
  const handlersFor = (seen: {
    decline?: CanopyOperationError;
  }): ReturnType<typeof createCoreCatalogHandlers> => {
    const noting =
      <A extends unknown[], R>(
        call: (...args: A) => Promise<R>,
      ): ((...args: A) => Promise<R>) =>
      async (...args) =>
        call(...args).catch((error: unknown) => {
          if (isDecline(error)) seen.decline = error;
          throw error;
        });
    const sourceHost: CoreCatalogHost = {
      snapshot: notHere,
      readSelection: notHere,
      replaceGlobalSelection: notHere,
      replaceWorkspaceSelection: notHere,
      refreshSources: host.refreshSources,
      findPlugin: notHere,
      installPlugin: notHere,
      listSources: () => host.listSources(),
      addGitSource: noting((repository: string) =>
        host.addGitSource(repository),
      ),
      deleteSource: noting(host.deleteSource),
    };
    return createCoreCatalogHandlers({ host: sourceHost, runs });
  };
  const assertPeerGrant = (context: CanopyHandlerContext): void => {
    if (!context.caller.grants.includes(CORE_CATALOG_PLUGIN_WRITE_GRANTS.local))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Catalog sources are changed through the desktop app.',
        retry: { kind: 'never' },
      });
  };
  const served = async <R>(
    context: CanopyHandlerContext,
    call: (
      handlers: ReturnType<typeof createCoreCatalogHandlers>,
    ) => Promise<R>,
  ): Promise<R> => {
    assertPeerGrant(context);
    try {
      host.assertRuns();
    } catch {
      return notHere();
    }
    const seen: { decline?: CanopyOperationError } = {};
    try {
      return await call(handlersFor(seen));
    } catch (error) {
      if (seen.decline || isDecline(error)) return notHere();
      throw error;
    }
  };
  return defineRuntimeModule({
    name: 'core.catalog.source.write',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        [UPSERT]: CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS[UPSERT],
        [DELETE]: CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS[DELETE],
        [REFRESH]: CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS[REFRESH],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [UPSERT]: (params, context) =>
          served(context, (handlers) =>
            Promise.resolve(handlers.instructions[UPSERT](params, context)),
          ),
        [DELETE]: (params, context) =>
          served(context, (handlers) =>
            Promise.resolve(handlers.instructions[DELETE](params, context)),
          ),
        [REFRESH]: async (params, context) => {
          assertPeerGrant(context);
          if (context.signal.aborted) throw canopyCancelledError();
          const hasBothProviders =
            params.providers.length === 2 &&
            params.providers.includes('claude') &&
            params.providers.includes('codex');
          if (hasBothProviders) {
            const state = await runs.receiptState({
              kind: REFRESH,
              context,
              params,
            });
            if (context.signal.aborted) throw canopyCancelledError();
            if (state === 'none') {
              try {
                host.assertRuns();
              } catch {
                throw refreshCliUnavailable();
              }
            }
          }
          return handlersFor({}).instructions[REFRESH](params, context);
        },
      },
      streams: {},
    },
  });
}
