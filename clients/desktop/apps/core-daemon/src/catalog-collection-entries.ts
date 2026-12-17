import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CollectionStoreRefusal,
  type CollectionStore,
} from '@canopy/core-runtime/node/catalog/collection-store';
import {
  createCoreCollectionEntryHandlers,
  projected,
  storedEntry,
  withStoredOwners,
  type CollectionEntryRead,
  type CollectionEntryRemoval,
  type CollectionEntryWrite,
  type CoreCollectionEntryHost,
  type RevisedCollection,
} from '@canopy/core-runtime/node/catalog/collection-entry-handlers';
import { CatalogMutationRuns } from '@canopy/core-runtime/node/catalog/mutation-runs';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon-services';
import { ResourceContextRefusal } from '@canopy/core-runtime/node/workspace/resource-context-guard';
import {
  CATALOG_COLLECTION_ERROR_CODES,
  CATALOG_COLLECTION_STORE_GRANT,
  CORE_CATALOG_COLLECTION_DUPLICATE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
  CatalogCollectionRevisionSchema,
  collectionEntryId,
  type CatalogCollectionMembers,
  type CatalogCollectionStoreConfig,
  type CatalogPluginCatalogListResult,
  type CatalogSelectionRefs,
} from '@canopy/protocol/canopy-core';
import { isLocalCollectionConfig } from '@canopy/protocol/collections';
import { createDaemonCollectionResourceContextGuard } from './resource-context-ports';

/*
 * CAN-9911 S-E1: core.catalog.entry.delete (both modes) and
 * core.catalog.entry.get `read: "management"` for local Collections, over
 * the daemon's one Collection store (T02) and its operation ledger. Electron
 * main keeps its subscribers and sends only the entry id and the revision or
 * hash it read. Since the S-E2 cutover the daemon alone checks the resource
 * context: under enforcement it refuses the stored bytes modes, as main did,
 * and declines a shared source, whose hosted share main re-authorizes.
 *
 * CAN-9911 S-E2: also core.catalog.entry.get `read: "entry"` and
 * core.catalog.entry.upsert without a shared revision, behind the resource
 * context guard and a fence on the daemon's account epoch, with members
 * resolved against the daemon's own catalog. Declined to main before any
 * effect: a shared source or skill members (main's organization skill
 * filters) under enforcement, an installed Collection, and any member the
 * daemon can't resolve (main's hosted account connections and managed
 * plugins may).
 *
 * CAN-9911 L5: core.catalog.collection.duplicate behind the same guard and
 * fence; a shared source under enforcement is declined to main.
 */

const DELETE = 'core.catalog.entry.delete' as const;
const GET = 'core.catalog.entry.get' as const;
const UPSERT = 'core.catalog.entry.upsert' as const;
const DUPLICATE = 'core.catalog.collection.duplicate' as const;
/** A stored config that can't be read, never confused with a revision. */
const UNREADABLE = Symbol('unreadable');

const refuse = (
  kind: 'capability_unavailable' | 'permission_denied',
  message: string,
): CanopyOperationError =>
  new CanopyOperationError({ kind, message, retry: { kind: 'never' } });

/** Only the launching desktop's proven peer, which runs main's checks first. */
function assertPeer(context: CanopyHandlerContext): void {
  if (!context.caller.grants.includes(CATALOG_COLLECTION_STORE_GRANT))
    throw refuse(
      'permission_denied',
      'Collections are managed through the desktop app.',
    );
}

/** The stored config with a revision, as main's store reads it. */
async function readStored(
  store: CollectionStore,
  id: string,
): Promise<RevisedCollection | null | typeof UNREADABLE> {
  let read = (await store.readConfig(id, false)).read;
  if (read.status === 'missing') read = (await store.readConfig(id, true)).read;
  if (read.status === 'missing') return null;
  if (read.status === 'failed') return UNREADABLE;
  const revision = CatalogCollectionRevisionSchema.safeParse(
    read.collection.revision,
  );
  return revision.success
    ? { ...read.collection, revision: revision.data }
    : UNREADABLE;
}

/** Whether every member is one of the installed refs. */
function resolves(
  members: CatalogCollectionMembers,
  refs: CatalogSelectionRefs,
): boolean {
  const all = <T>(
    wanted: T[],
    installed: T[],
    key: (ref: T) => string,
  ): boolean => {
    const keys = new Set(installed.map(key));
    return wanted.every((ref) => keys.has(key(ref)));
  };
  return (
    all(
      members.skills,
      refs.skillRefs,
      (r) => `${r.sourceId}\0${r.skillName}`,
    ) &&
    all(
      members.plugins,
      refs.pluginRefs,
      (r) => `${r.marketplaceId}\0${r.pluginName}`,
    ) &&
    all(
      members.mcpServers,
      refs.mcpServerRefs,
      (r) => `${r.serverId}\0${r.configId}`,
    )
  );
}

function storeHost(store: CollectionStore): Pick<
  CoreCollectionEntryHost,
  'delete' | 'readManagement' | 'deleteCorrupt'
> & {
  /** S-E2: the local entry's create and replace, fenced before the write. */
  writes(
    fence: () => Promise<void>,
    createId: string,
  ): Pick<CoreCollectionEntryHost, 'create' | 'replace'>;
} {
  const revised = async (
    id: string,
  ): Promise<string | null | typeof UNREADABLE> => {
    const stored = await readStored(store, id);
    return stored === null || stored === UNREADABLE ? stored : stored.revision;
  };
  const conflictOrState = async (
    id: string,
  ): Promise<Exclude<CollectionEntryRemoval, { status: 'deleted' }>> => {
    const latest = await revised(id);
    if (latest === null) return { status: 'missing' };
    if (latest === UNREADABLE) return { status: 'unreadable' };
    return { status: 'conflict', currentRevision: latest };
  };
  return {
    async delete(id, expectedRevision) {
      const current = await revised(id);
      if (current === null) return { status: 'missing' };
      if (current === UNREADABLE) return { status: 'unreadable' };
      if (current !== expectedRevision)
        return { status: 'conflict', currentRevision: current };
      try {
        await store.delete(id, {
          kind: 'revision',
          revision: expectedRevision,
        });
        return { status: 'deleted' };
      } catch (error) {
        if (!(error instanceof CollectionStoreRefusal)) throw error;
        if (error.code === 'not_found') return { status: 'missing' };
        if (error.code !== 'conflict') throw error;
        return conflictOrState(id);
      }
    },
    async readManagement(id) {
      const current = await revised(id);
      if (current === null) return { status: 'missing' };
      if (current !== UNREADABLE) return { status: 'found', revision: current };
      const state = await store.readBytesState(id).catch(() => null);
      if (state === null || state.status === 'unreadable')
        return { status: 'unreadable' };
      if (state.status === 'missing') return { status: 'missing' };
      if (state.status === 'corrupt')
        return { status: 'corrupt', storedBytesHash: state.storedBytesHash };
      // Repaired between the two reads: answer its revision once it reads.
      const repaired = await revised(id);
      if (repaired === null) return { status: 'missing' };
      return repaired === UNREADABLE
        ? { status: 'unreadable' }
        : { status: 'found', revision: repaired };
    },
    async deleteCorrupt(id, storedBytesHash) {
      const { outcome } = await store.deleteCorrupt(id, storedBytesHash);
      if (outcome === 'readable') return conflictOrState(id);
      return { status: outcome };
    },
    writes(fence, createId) {
      const save = async (
        prepared: CatalogCollectionStoreConfig,
        expected: Parameters<CollectionStore['write']>[1],
      ): Promise<CollectionEntryWrite> => {
        await fence();
        try {
          const { collection } = await store.write(prepared, expected);
          const revision = CatalogCollectionRevisionSchema.parse(
            collection.revision,
          );
          return {
            status: 'written',
            entry: storedEntry({ ...collection, revision }),
          };
        } catch (error) {
          if (!(error instanceof CollectionStoreRefusal)) throw error;
          if (error.code === 'not_found') return { status: 'missing' };
          if (error.code !== 'conflict') throw error;
          return conflictOrState(prepared.id);
        }
      };
      const fields = (
        draft: Parameters<CoreCollectionEntryHost['create']>[0],
      ): Pick<
        CatalogCollectionStoreConfig,
        'revision' | 'name' | 'description' | 'skills' | 'plugins' | 'updatedAt'
      > => ({
        revision: randomUUID(),
        name: draft.name,
        description: draft.description,
        skills: draft.members.skills,
        plugins: draft.members.plugins,
        updatedAt: new Date().toISOString(),
      });
      return {
        async create(draft) {
          const written = await save(
            {
              ...fields(draft),
              id: createId,
              mcpServers: draft.members.mcpServers,
            },
            { kind: 'absent' },
          );
          if (written.status !== 'written')
            throw new Error('The Collection could not be created.');
          return written.entry;
        },
        async replace(id, expectedRevision, draft, fits) {
          const current = await readStored(store, id);
          if (current === null) return { status: 'missing' };
          if (current === UNREADABLE || !projected(current))
            return { status: 'unreadable' };
          if (current.revision !== expectedRevision)
            return { status: 'conflict', currentRevision: current.revision };
          const mcpServers = withStoredOwners(
            draft.members.mcpServers,
            current.mcpServers,
          );
          if (mcpServers === null) return { status: 'ambiguousMembers' };
          const prepared = { ...current, ...fields(draft), mcpServers };
          if (fits && !fits(storedEntry(prepared)))
            return { status: 'tooLarge' };
          return save(prepared, {
            kind: 'revision',
            revision: expectedRevision,
          });
        },
      };
    },
  };
}

export function createDaemonCatalogCollectionEntries(options: {
  /** The daemon's one Collection store (T02), never a second queue. */
  store: CollectionStore;
  /** The daemon's operation ledger, which main's own catalog runs share. */
  operations: OperationServicePort;
  /** CAN-9911 R1: what the daemon's resource context guard reads. */
  workspaceContext?: RuntimeModule;
  cloudAccount?: DaemonCloudAccountServices;
  dataRoot?: string;
  /** S-E2: the daemon's catalog reads, which entry members resolve against. */
  pluginReads?: RuntimeModule;
}): RuntimeModule {
  const guard = createDaemonCollectionResourceContextGuard(options);
  const storeIdOf = (entryId: string): string =>
    entryId.slice(collectionEntryId('').length);
  // A refusal is the op's own entryUnreadable; a policy denial is
  // permission_denied, so main records it as its own.
  const refused = (error: unknown): unknown =>
    error instanceof ResourceContextRefusal
      ? new CanopyOperationError({
          kind: error.policy ? 'permission_denied' : 'failed_precondition',
          code: CATALOG_COLLECTION_ERROR_CODES.entryUnreadable,
          message: error.message,
          retry: { kind: 'never' },
        })
      : error;
  const notHere = (): never => {
    throw refuse(
      'capability_unavailable',
      'This Collection operation runs in the desktop app.',
    );
  };
  const guarded = async (
    entryId: string,
    signal: AbortSignal,
    storedBytes = false,
  ): Promise<void> => {
    const id = storeIdOf(entryId);
    await guard
      ?.assertLocalCollectionManagement(id, signal)
      .catch((error: unknown) => {
        throw refused(error);
      });
    if (!guard?.enforced()) return;
    // Refused before any read, so a refused caller learns nothing of the bytes.
    const stored = storedBytes
      ? UNREADABLE
      : await readStored(options.store, id);
    if (stored === UNREADABLE)
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: CATALOG_COLLECTION_ERROR_CODES.entryUnreadable,
        message: "This collection's stored copy can't be read.",
        retry: { kind: 'never' },
      });
    if (stored?.sharedSource) notHere();
  };
  // S-E2: the guard before an entry read or write, and its fence.
  const entryGuarded = async (
    id: string,
    signal: AbortSignal,
  ): Promise<{ enforced: boolean; fence: () => Promise<void> }> => {
    const check = await guard
      ?.assertLocalCollectionEntry(id, signal)
      .catch((error: unknown) => {
        throw refused(error);
      });
    return {
      enforced: guard?.enforced() ?? false,
      fence: () =>
        (check?.() ?? Promise.resolve()).catch((error: unknown) => {
          throw refused(error);
        }),
    };
  };
  // The daemon's own catalog, whose rows carry the refs; without it, main.
  const installed = async (
    context: CanopyHandlerContext,
  ): Promise<CatalogSelectionRefs> => {
    const list =
      options.pluginReads?.handlers.queries['core.catalog.plugin.catalog.list'];
    if (!list) return notHere();
    const catalog = (await Promise.resolve(
      list({ projectId: 'collections' }, context),
    ).catch(notHere)) as CatalogPluginCatalogListResult;
    return {
      collectionIds: [],
      skillRefs: catalog.skills,
      pluginRefs: catalog.plugins,
      mcpServerRefs: catalog.mcpServers,
    };
  };
  const host = storeHost(options.store);
  const base: CoreCollectionEntryHost = {
    ...host,
    read: notHere,
    create: notHere,
    replace: notHere,
    analyze: notHere,
    dropAnalysis: notHere,
    signedInAccountId: notHere,
    commit: notHere,
    readImportReadiness: notHere,
    install: notHere,
  };
  // One owner per kind: main's owner session registers core.catalog here.
  const runs = new CatalogMutationRuns({ ...options, ownerRegistered: true });
  const handlers = createCoreCollectionEntryHandlers({
    host: base,
    runs,
    installed: notHere,
  });
  /** One call's handlers over what it read, checked and resolved. */
  const entryHandlers = (
    refs: CatalogSelectionRefs,
    fence: () => Promise<void>,
    id: string,
    read: CollectionEntryRead,
  ): ReturnType<typeof createCoreCollectionEntryHandlers> =>
    createCoreCollectionEntryHandlers({
      host: {
        ...base,
        ...host.writes(fence, id),
        read: () => Promise.resolve(read),
      },
      runs,
      installed: () => Promise.resolve(refs),
    });
  return defineRuntimeModule({
    name: 'core.catalog.entry.collection',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
      instructions: {
        [DELETE]: CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS[DELETE],
        [UPSERT]: CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS[UPSERT],
        ...CORE_CATALOG_COLLECTION_DUPLICATE_INSTRUCTION_DEFINITIONS,
      },
      streams: {},
    },
    handlers: {
      queries: {
        [GET]: async (params, context) => {
          assertPeer(context);
          // Declined before any read: `importReadiness` stays in main.
          if (params.read === 'importReadiness') return notHere();
          if (params.read === 'management') {
            await guarded(params.entryId, context.signal);
            return handlers.queries[GET](params, context);
          }
          const id = storeIdOf(params.entryId);
          const { enforced, fence } = await entryGuarded(id, context.signal);
          const stored = await readStored(options.store, id);
          const refs = await installed(context);
          const entry = typeof stored === 'object' && stored;
          if (
            entry &&
            ((enforced && (entry.sharedSource || entry.skills.length)) ||
              !resolves(entry, refs))
          )
            return notHere();
          const found = entry && projected(entry);
          const answer = await entryHandlers(
            refs,
            fence,
            id,
            found
              ? { status: 'found', entry: found }
              : { status: stored === null ? 'missing' : 'unreadable' },
          ).queries[GET](params, context);
          await fence();
          return answer;
        },
      },
      instructions: {
        [DELETE]: async (params, context) => {
          assertPeer(context);
          await guarded(
            params.entryId,
            context.signal,
            'expectedStoredBytesHash' in params,
          );
          return handlers.instructions[DELETE](params, context);
        },
        [UPSERT]: async (params, context) => {
          assertPeer(context);
          // Applying a shared revision stays in main.
          if (params.sharedRevision !== null) return notHere();
          const id =
            params.entryId === null ? randomUUID() : storeIdOf(params.entryId);
          const { enforced, fence } = await entryGuarded(id, context.signal);
          const stored =
            params.entryId === null
              ? null
              : await readStored(options.store, id);
          const refs = await installed(context);
          if (
            (enforced &&
              (params.members.skills.length ||
                (typeof stored === 'object' && stored?.sharedSource))) ||
            !resolves(params.members, refs)
          )
            return notHere();
          return entryHandlers(refs, fence, id, {
            status: 'missing',
          }).instructions[UPSERT](params, context);
        },
        [DUPLICATE]: async ({ id }, context) => {
          assertPeer(context);
          const { enforced, fence } = await entryGuarded(id, context.signal);
          const stored = await readStored(options.store, id);
          if (stored === null)
            throw new CanopyOperationError({
              kind: 'not_found',
              code: 'core.catalog.collectionStore.notFound',
              message: 'Collection not found.',
              retry: { kind: 'never' },
            });
          if (stored === UNREADABLE || !isLocalCollectionConfig(stored))
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              code: 'core.catalog.collectionStore.invalid',
              message: 'A complete local Collection snapshot is required.',
              retry: { kind: 'never' },
            });
          if (enforced && stored.sharedSource) return notHere();
          const now = new Date().toISOString();
          await fence();
          return options.store.write(
            {
              revision: randomUUID(),
              id: randomUUID(),
              name: `${stored.name} copy`.trim(),
              description: stored.description,
              skills: stored.skills,
              plugins: stored.plugins,
              mcpServers: stored.mcpServers,
              createdAt: now,
              updatedAt: now,
            },
            { kind: 'absent' },
            context.signal,
          );
        },
      },
      streams: {},
    },
  });
}
