import { randomUUID } from 'node:crypto';
import {
  createCollectionStore,
  type CollectionStore,
} from '@canopy/core-runtime/node/catalog/collection-store';
import type {
  CollectionConfig,
  CollectionConfigFile,
  CollectionIndexFile,
} from '@canopy/desktop-shared/types/collections';
import { CatalogCollectionStoreIdSchema } from '@canopy/protocol/canopy-core';
import type * as CollectionStoreModule from '../collection-store';

/**
 * Test-only stand-in for `collections/collection-store` (CAN-9911 T02).
 *
 * In production that module is a client of the core daemon, which is the
 * store's one writer. Goldens whose subject is something else (skill secret
 * refusal, plugin read equivalence) run without a daemon socket or a proven
 * desktop peer, so they back the same exports with the daemon's own store,
 * `createCollectionStore`, over the test's data root, in process. Reads,
 * repairs, legacy conversion and writes therefore behave exactly as the
 * daemon serves them; main's authorization facts are not exercised here.
 */
export function inProcessCollectionStoreModule(
  dataRoot: () => string,
): Pick<
  typeof CollectionStoreModule,
  | 'readCollectionIndex'
  | 'readCollectionConfig'
  | 'readCollectionConfigForBackgroundAuthorization'
  | 'readCollectionForBackgroundInventory'
  | 'readPersonalCollectionConfig'
  | 'readPersonalCollectionIndex'
  | 'saveCollectionConfig'
  | 'deleteCollectionConfig'
  | 'writeCollectionRemoteMetadata'
  | 'clearCollectionRemoteMetadataByRemoteId'
  | 'rollbackNewCollectionInstall'
> {
  const stores = new Map<string, CollectionStore>();
  const store = (): CollectionStore => {
    const root = dataRoot();
    let found = stores.get(root);
    if (found === undefined) {
      found = createCollectionStore({
        dataRoot: root,
        platform: { flushDirectory: () => Promise.resolve(undefined) },
        warn: () => undefined,
      });
      stores.set(root, found);
    }
    return found;
  };

  async function readConfig(id: string): Promise<CollectionConfigFile | null> {
    const { read } = await store().readConfig(id, true);
    if (read.status === 'found')
      return { version: 2, collection: read.collection };
    if (read.status === 'missing') return null;
    throw new Error(read.message);
  }

  async function readListed(): Promise<CollectionIndexFile> {
    return (await store().readIndex('listed')).index;
  }

  /** The Personal sync view: a config that cannot be read is left out. */
  async function readPersonal(
    id: string,
  ): Promise<CollectionConfigFile | null> {
    try {
      return await readConfig(id);
    } catch {
      return null;
    }
  }

  return {
    readCollectionIndex: readListed,
    readCollectionConfig: (id) => readConfig(id),
    readCollectionConfigForBackgroundAuthorization: readConfig,
    readCollectionForBackgroundInventory: async (id) => {
      if (!CatalogCollectionStoreIdSchema.safeParse(id).success)
        return { status: 'missing' };
      const { read } = await store().readConfig(id, true);
      if (read.status === 'found')
        return {
          status: 'found',
          file: { version: 2, collection: read.collection },
        };
      return read.status === 'missing'
        ? { status: 'missing' }
        : { status: 'unreadable' };
    },
    readPersonalCollectionConfig: readPersonal,
    readPersonalCollectionIndex: async () => {
      const index = await readListed();
      const allowed = await Promise.all(
        index.collections.map(
          async (entry) => (await readPersonal(entry.id)) !== null,
        ),
      );
      return {
        ...index,
        collections: index.collections.filter((_entry, at) => allowed[at]),
      };
    },
    saveCollectionConfig: async (input): Promise<CollectionConfig> => {
      const existing = input.id ? await readConfig(input.id) : null;
      const prepared: CollectionConfig = {
        revision: randomUUID(),
        id: input.id || randomUUID(),
        name: input.name.trim(),
        description: input.description ?? '',
        skills: input.skills ?? [],
        plugins: input.plugins ?? [],
        mcpServers: input.mcpServers ?? [],
        updatedAt: new Date().toISOString(),
        ...(input.sharedSource ? { sharedSource: input.sharedSource } : {}),
      };
      const revision = existing?.collection.revision;
      const written = await store().write(
        { ...prepared },
        revision === undefined
          ? { kind: 'absent' }
          : { kind: 'revision', revision },
      );
      return written.collection;
    },
    deleteCollectionConfig: async (id) => {
      await store().delete(id, { kind: 'any' });
    },
    writeCollectionRemoteMetadata: async (id, remote) =>
      (await store().setRemote(id, remote)).found,
    clearCollectionRemoteMetadataByRemoteId: async (remoteId) =>
      (await store().clearRemoteByRemoteId(remoteId)).count,
    rollbackNewCollectionInstall: async (expected, initial) => {
      const revisions = [expected.revision, initial?.revision].filter(
        (revision): revision is string => !!revision,
      );
      await store().rollback(expected.id, revisions);
    },
  };
}
