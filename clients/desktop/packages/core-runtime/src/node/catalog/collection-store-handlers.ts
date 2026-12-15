import type {
  CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS,
  CatalogCollectionStoreErrorCode,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
} from '../../runtime/types';
import {
  CollectionStoreRefusal,
  type CollectionStore,
} from './collection-store';

/**
 * `core.catalog.collection.{index.get,get,save,delete}` over the one local
 * Collection store (CAN-9911 T02). The core daemon serves them over its data
 * root; Electron main never serves them in process.
 */

const REFUSAL_CODES: Record<
  CollectionStoreRefusal['code'],
  CatalogCollectionStoreErrorCode
> = {
  conflict: 'core.catalog.collectionStore.conflict',
  not_found: 'core.catalog.collectionStore.notFound',
  invalid: 'core.catalog.collectionStore.invalid',
  index_rebuilding: 'core.catalog.collectionStore.indexRebuilding',
  rollback_changed: 'core.catalog.collectionStore.rollbackChanged',
};

/**
 * Refusals keep the words main's store always showed. Any other failure is
 * a file the core could not read or write: reported without its message,
 * which can carry a host path.
 */
function asOperationError(
  error: unknown,
  query: boolean,
  signal: AbortSignal,
): unknown {
  if (error instanceof CanopyOperationError) return error;
  // The caller cancelled or its lease ended: the store stopped before its next
  // rename, or restored what it had started.
  if (signal.aborted)
    return new CanopyOperationError({
      kind: 'cancelled',
      message: 'The collection store call was cancelled.',
      retry: { kind: 'never' },
    });
  if (error instanceof CollectionStoreRefusal)
    return new CanopyOperationError({
      kind:
        error.code === 'invalid'
          ? 'invalid_argument'
          : error.code === 'not_found'
            ? 'not_found'
            : error.code === 'index_rebuilding'
              ? 'failed_precondition'
              : 'conflict',
      code: REFUSAL_CODES[error.code],
      message: error.message,
      retry: { kind: 'never' },
    });
  return new CanopyOperationError({
    kind: 'unavailable',
    message: query
      ? 'The collection store could not be read. Try again.'
      : 'The collection store could not be written.',
    retry: query ? { kind: 'same_request' } : { kind: 'never' },
  });
}

async function refusing<T>(
  signal: AbortSignal,
  run: () => Promise<T>,
  query = false,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw asOperationError(error, query, signal);
  }
}

export function createCoreCollectionStoreHandlers(store: CollectionStore): {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS
  >;
} {
  return {
    queries: {
      'core.catalog.collection.index.get': ({ view }, { signal }) =>
        refusing(signal, () => store.readIndex(view, signal), true),
      'core.catalog.collection.get': ({ id, read }, { signal }) =>
        refusing(
          signal,
          async () => {
            if (read === 'bytesState')
              return {
                status: 'bytesState' as const,
                state: await store.readBytesState(id),
              };
            const { read: result, inventoryChanged } = await store.readConfig(
              id,
              read === 'config',
              signal,
            );
            return { ...result, inventoryChanged };
          },
          true,
        ),
    },
    instructions: {
      'core.catalog.collection.save': (params, { signal }) =>
        refusing(signal, async () => {
          switch (params.kind) {
            case 'write': {
              const written = await store.write(
                params.collection,
                params.expected,
                signal,
              );
              return { kind: 'write' as const, ...written };
            }
            case 'remoteSet': {
              const set = await store.setRemote(
                params.id,
                params.remote,
                signal,
              );
              return { kind: 'remoteSet' as const, ...set };
            }
            case 'remoteClear': {
              const cleared = await store.clearRemoteByRemoteId(
                params.remoteId,
                signal,
              );
              return { kind: 'remoteClear' as const, ...cleared };
            }
          }
        }),
      'core.catalog.collection.delete': (params, { signal }) =>
        refusing(signal, async () => {
          switch (params.kind) {
            case 'delete': {
              const deleted = await store.delete(
                params.id,
                params.expected,
                signal,
              );
              return { kind: 'delete' as const, ...deleted };
            }
            case 'corrupt': {
              const result = await store.deleteCorrupt(
                params.id,
                params.storedBytesHash,
                signal,
              );
              return { kind: 'corrupt' as const, ...result };
            }
            case 'rollback': {
              const result = await store.rollback(
                params.id,
                params.acceptedRevisions,
                signal,
              );
              return { kind: 'rollback' as const, ...result };
            }
          }
        }),
    },
  };
}
