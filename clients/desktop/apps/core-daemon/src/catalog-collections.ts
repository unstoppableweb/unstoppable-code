import { join } from 'node:path';
import {
  readReceipts,
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import {
  createCollectionStore,
  CollectionStoreRefusal,
  type CollectionStore,
  type CollectionStoreDiskPlatform,
} from '@canopy/core-runtime/node/catalog/collection-store';
import { createCoreCollectionStoreHandlers } from '@canopy/core-runtime/node/catalog/collection-store-handlers';
import {
  CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

const daemonPlatform: CollectionStoreDiskPlatform = { flushDirectory };

export function createDaemonCollectionStore(options: {
  dataRoot: string;
  platform?: CollectionStoreDiskPlatform;
}): CollectionStore {
  return createCollectionStore({
    dataRoot: options.dataRoot,
    platform: options.platform ?? daemonPlatform,
    async assertMutable(id, reservation) {
      const file = join(options.dataRoot, RESOURCE_INSTALL_RECEIPTS_FILE_NAME);
      const { pendingCollection } = await readReceipts(file, true, false);
      if (
        reservation
          ? pendingCollection?.localId !== id ||
            pendingCollection.revision !== reservation
          : pendingCollection?.localId === id
      )
        throw new CollectionStoreRefusal(
          'conflict',
          'Collection receipt is awaiting settlement.',
        );
    },
  });
}

export function createDaemonCatalogCollections(options: {
  dataRoot: string;
  platform?: CollectionStoreDiskPlatform;
  store?: CollectionStore;
}): RuntimeModule {
  const handlers = createCoreCollectionStoreHandlers(
    options.store ?? createDaemonCollectionStore(options),
  );
  return defineRuntimeModule({
    name: 'core.catalog.collection.store',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: {},
    },
  });
}
