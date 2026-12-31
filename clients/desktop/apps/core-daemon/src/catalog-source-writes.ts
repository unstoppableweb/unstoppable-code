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

/*
 * CAN-9911 L5: core.catalog.source.upsert and core.catalog.source.delete for
 * the launching desktop's proven peer, over the daemon's marketplace host and
 * its operation ledger. Main keeps the Codex pin check and the selection
 * prune of a delete and the inventory refresh after either.
 *
 * A decline before any effect reaches main as `capability_unavailable` (no
 * code), and main runs the whole op in process under its own receipt:
 * a host that cannot run the CLIs (before admission), a share-named source,
 * and TRANSITIONAL (S1 Q1/Q3) a credential or Codex already-added refusal
 * from the add's provider legs, which main's Portal add repairs. The
 * ledger keeps such an upsert as failed under the peer's key; main's own
 * receipt answers that key's retries.
 */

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
  /** The daemon's operation ledger, which main's catalog runs share. */
  operations: OperationServicePort;
}): RuntimeModule {
  const { host } = options;
  // One owner per kind: main's owner session registers core.catalog here.
  const runs = new CatalogMutationRuns({ ...options, ownerRegistered: true });
  /** One call's handlers; `seen` holds a decline the handler would hide. */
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
        // CAN-9911 L5: core-daemon owns the whole refresh with no main
        // fallback. Check CLI availability synchronously before admission on
        // new requests only, so recorded keys still replay and reused keys
        // still report conflict.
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
