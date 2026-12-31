import { parseInstalledAt } from '@canopy/protocol/installed-items';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CATALOG_COLLECTION_STORE_GRANT,
  CatalogCollectionStoreIdSchema,
} from '@canopy/protocol/canopy-core';
import {
  classifyError,
  readErrorClassification,
} from '@canopy/protocol/app-errors/classification';
import { isMissingFileError } from '@canopy/desktop-shared/node/lib/fs-utils';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  resourceContextEnabled,
  resourceAccountSnapshot,
  assertResourceAccountSnapshot,
  resourceContextSnapshot,
  assertResourceContextSnapshot,
  assertResourceContextForContext,
} from '../lib/resource-context';
import {
  assertInstalledResourceContext,
  assertLocalCollectionManagementContext,
  classifyInstalledResourceBinding,
  recordResourceInstall,
} from '../lib/resource-install-context';
import {
  getSharedCollection,
  getSharedCollectionForContext,
} from './canopy-server-client';
import {
  recordSharedItemInstall,
  recordSharedItemUninstall,
} from '../canopy-cloud/shared-item-subscriptions';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  CollectionConfig,
  CollectionConfigFile,
  CollectionIndexFile,
} from '@canopy/desktop-shared/types/collections';
import { notifyDesktopInventoryChanged } from '../services/desktop-inventory-sync-signals';
import { classifyInstalledResourceOrigin } from '../lib/resource-install-context';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  daemonNotOfferedError,
  daemonUnavailableError,
  selectDaemonMcpCurated,
} from '../lib/daemon-mcp-curated-route';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/**
 * Electron main's local Collection store on the daemon (CAN-9911 T02). The
 * daemon is the store's one writer on macOS, Linux and Windows: every read,
 * repair, save, delete, author link change and rollback is a call over main's
 * proven peer. Main never writes or reads `<data>/collections` itself; its
 * former direct readers read through here since CAN-10233. An
 * unreachable or latched daemon, another data root spelling, or a daemon that
 * does not offer an operation throws before anything is sent, with no
 * in-process call; a write already sent is never replayed.
 */
export const DAEMON_COLLECTION_STORE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const OP_INDEX = 'core.catalog.collection.index.get' as const;
const OP_GET = 'core.catalog.collection.get' as const;
const OP_SAVE = 'core.catalog.collection.save' as const;
const OP_DELETE = 'core.catalog.collection.delete' as const;

const owner = new AbortController();

/** The daemon's refusals keep the classes and words main's callers check. */
function storeError(error: unknown): unknown {
  if (!(error instanceof CanopyOperationError)) return error;
  const { code } = error.payload;
  if (code === 'core.catalog.collectionStore.conflict')
    return new CollectionMutationError('conflict', error.message);
  if (code === 'core.catalog.collectionStore.notFound')
    return new CollectionMutationError('not_found', error.message);
  return code?.startsWith('core.catalog.collectionStore.')
    ? new Error(error.message)
    : error;
}

// A listing reads every row through here; the daemon admits a bounded number
// of requests per connection, so main keeps at most this many in flight.
const MAX_IN_FLIGHT = 32;
let inFlight = 0;
const waiting: Array<() => void> = [];

/**
 * One store call over main's proven peer. It throws before anything is sent
 * when the daemon is not selected or latched, cannot be reached, serves
 * another data root spelling or does not offer the operation; a call already
 * sent is never replayed, and its answer is always awaited. `beforeSend` runs
 * the caller's last checks once the session is ready, immediately before the
 * call is sent.
 */
async function store<T>(
  operation: string,
  write: boolean,
  call: (session: ElectronDaemonClient) => Promise<T>,
  beforeSend?: () => Promise<void>,
): Promise<T> {
  while (inFlight >= MAX_IN_FLIGHT)
    await new Promise<void>((resolve) => waiting.push(resolve));
  inFlight += 1;
  let sent = false;
  try {
    let session: ElectronDaemonClient | undefined;
    const health = getElectronDaemonHealth();
    try {
      if (selectDaemonMcpCurated(DAEMON_COLLECTION_STORE_PLATFORMS)) {
        health.setConsumerEnabled('collection_store', true);
        let context: { authorityId: string; canonicalDataRoot: string };
        try {
          context = await getElectronDaemonFilesContext();
        } catch (error) {
          throw markUnreachable(error, 'host_unavailable');
        }
        if (await isSameDataRoot(context.canonicalDataRoot, getDataDir()))
          session = (
            await getElectronDaemonConnections().get(
              {
                principalId: 'local-desktop-user',
                clientInstanceId: 'electron-main:collection-store',
                authorityId: context.authorityId,
                interfaceKind: 'desktop',
                grants: [CATALOG_COLLECTION_STORE_GRANT],
              },
              owner.signal,
            )
          ).client;
      }
    } catch (error) {
      const reason = daemonUnreachableReason(error);
      if (reason === null) throw error;
      health.noteFallback('collection_store', reason);
    }
    if (!session)
      throw daemonUnavailableError(write ? 'never' : 'same_request');
    if (!session.manifest.has('operations', operation))
      throw daemonNotOfferedError();
    await beforeSend?.();
    sent = true;
    try {
      return await call(session);
    } catch (error) {
      const wrapped =
        session.signal.aborted && !owner.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : error;
      if (daemonUnreachableReason(wrapped) !== null)
        // Sent, then the connection dropped: the outcome is unknown and the
        // call is never replayed.
        throw new CanopyOperationError({
          kind: 'unavailable',
          message:
            "The app's background service stopped before it answered. Reload the collection and try again.",
          retry: { kind: 'never' },
        });
      if (
        wrapped instanceof CanopyClientError ||
        wrapped instanceof CanopyOperationError
      )
        throw new CanopyOperationError(wrapped.payload);
      throw wrapped;
    }
  } catch (error) {
    // A write that reached the daemon may have changed the index before it
    // failed; subscribers re-read. Reads and unsent calls never signal.
    if (write && sent) noteInventory(true);
    throw storeError(error);
  } finally {
    inFlight -= 1;
    waiting.shift()?.();
  }
}

// CAN-9911 T02: the core daemon is the one writer of `<data>/collections`.
// Every read, repair, legacy conversion, save, delete, author link change and
// rollback below is a call to it (the daemon client above); this
// module never reads or writes the store's files. It keeps what needs main:
// the resource context and account snapshots, hosted share reads under main's
// cloud credential, install receipts, shared item subscriptions and the
// inventory signal. A write sends the revision its decisions were made on,
// and the daemon refuses it under its own queue when the store moved since.
// An unreachable daemon refuses every call before it is sent: there is no
// in-process writer to fall back to.
//
// This queue orders main's own multi-step calls (read, authorize, write), as
// the store lock always did; it holds no file. Network/import work should
// capture a revision and finalize through a guarded save rather than
// retaining it across installation.
let collectionStoreTail: Promise<unknown> = Promise.resolve();
const mutationContext = new AsyncLocalStorage<{
  snapshot?: string;
  accountSnapshot?: number;
  active: boolean;
}>();

async function assertMutationContext(): Promise<void> {
  const snapshot = mutationContext.getStore()?.snapshot;
  if (snapshot !== undefined) await assertResourceContextSnapshot(snapshot);
  const accountSnapshot = mutationContext.getStore()?.accountSnapshot;
  if (accountSnapshot !== undefined)
    await assertResourceAccountSnapshot(accountSnapshot);
}

async function withCollectionStoreLock<T>(
  work: () => Promise<T>,
  context?: WorkspaceContext,
): Promise<T> {
  if (mutationContext.getStore()?.active) return work();
  const snapshot =
    resourceContextEnabled() && context === undefined
      ? await resourceContextSnapshot()
      : undefined;
  const accountSnapshot =
    resourceContextEnabled() && context !== undefined
      ? await resourceAccountSnapshot()
      : undefined;
  const result = collectionStoreTail.then(() =>
    mutationContext.run(
      { snapshot, accountSnapshot, active: true },
      async () => {
        const lease = mutationContext.getStore();
        try {
          await assertMutationContext();
          return await work();
        } finally {
          if (lease) lease.active = false;
        }
      },
    ),
  );
  collectionStoreTail = result.catch(() => undefined);
  return result;
}

/** Tell subscribers when the daemon wrote the index (which the portal projects). */
function noteInventory(inventoryChanged: boolean): void {
  if (!inventoryChanged) return;
  // Subscribers must queue their own reads/repairs, not inherit this lease.
  mutationContext.exit(() => notifyDesktopInventoryChanged(['collections']));
}

export interface CollectionSaveGuard {
  /** Required for a guarded replacement; a missing row is never recreated. */
  expectedRevision: string | undefined;
  /** Revalidate the originating Portal session/project immediately before writes. */
  assertCurrent?: () => Promise<void>;
  /** Check the complete stored response before any persistence effects. */
  validatePrepared?: (collection: CollectionConfig) => void;
  /**
   * Runs once the write is ready, just before it is sent to the daemon
   * (CAN-4170 PR 4d); a rejection sends nothing.
   */
  beforeRename?: () => Promise<void>;
  /** Throws to stop before each hosted read and the write (CAN-4170 PR 4d). */
  checkpoint?: () => void;
  /** Aborts each hosted read, also before it is sent (CAN-4170 PR 4d). */
  signal?: AbortSignal;
}

export class CollectionMutationError extends Error {
  constructor(
    readonly code: 'conflict' | 'not_found',
    message: string,
  ) {
    super(message);
  }
}

const SAFE_ID_RE = /^[a-f0-9-]+$/;

function unexpectedAnswer(): Error {
  return new Error('Unexpected store answer.');
}

/**
 * A per-row read that failed because the store is unreachable is an outage,
 * not a missing or unauthorized row: the listing fails instead.
 */
function throwOutage(error: unknown): void {
  if (error instanceof CanopyOperationError) throw error;
}

async function readCollectionConfigUnfiltered(
  id: string,
  recoverLegacy = true,
): Promise<CollectionConfigFile | null> {
  if (!id || !SAFE_ID_RE.test(id)) {
    throw new Error(`Invalid Collection id: ${id}`);
  }
  const result = await store(OP_GET, false, (session) =>
    session.query(OP_GET, {
      id,
      read: recoverLegacy ? 'config' : 'configNoRecovery',
    }),
  );
  if (result.status === 'bytesState') throw unexpectedAnswer();
  noteInventory(result.inventoryChanged);
  switch (result.status) {
    case 'found':
      return {
        version: 2,
        collection: result.collection,
      };
    case 'missing':
      return null;
    case 'failed':
      if (result.errno !== null)
        // An I/O error, with its code for `isErrnoException` callers.
        throw Object.assign(new Error(result.message), { code: result.errno });
      if (result.errorName === 'SyntaxError')
        throw new SyntaxError(result.message);
      if (result.errorName === 'TypeError') throw new TypeError(result.message);
      throw new Error(result.message);
  }
}

async function readCollectionIndexUnfiltered(
  view: 'listed' | 'all',
): Promise<CollectionIndexFile> {
  const result = await store(OP_INDEX, false, (session) =>
    session.query(OP_INDEX, { view }),
  );
  noteInventory(result.inventoryChanged);
  return result.index;
}

/** The index for listing; refused while the daemon's rebuild is incomplete. */
async function readListedCollectionIndex(): Promise<CollectionIndexFile> {
  return withCollectionStoreLock(() => readCollectionIndexUnfiltered('listed'));
}

/** Config reads stay parallel; only missing-file legacy recovery queues. */
async function readCollectionConfigWithRecovery(
  id: string,
): Promise<CollectionConfigFile | null> {
  const file = await readCollectionConfigUnfiltered(id, false);
  return (
    file ?? withCollectionStoreLock(() => readCollectionConfigUnfiltered(id))
  );
}

/** Inventory for the background policy resolver, including legacy migration.
 * The caller must authorize both the collection origin and its members before use.
 */
export async function readCollectionConfigForBackgroundAuthorization(
  id: string,
): Promise<CollectionConfigFile | null> {
  return readCollectionConfigWithRecovery(id);
}

export type BackgroundCollectionRead =
  | { status: 'found'; file: CollectionConfigFile }
  | { status: 'missing' }
  | { status: 'unreadable' };

/**
 * One Collection for main's former direct readers (CAN-10233): MCP
 * inventory, the pipeline plugin resolver, recommended plugins and
 * installed-item status. An id the store can't name is missing, never sent;
 * a config the daemon can't read is unreadable. A store outage throws,
 * presented as the background service's outage (as the MCP server route's).
 * The caller must authorize both the collection origin and its members.
 */
export async function readCollectionForBackgroundInventory(
  id: string,
): Promise<BackgroundCollectionRead> {
  if (!CatalogCollectionStoreIdSchema.safeParse(id).success)
    return { status: 'missing' };
  try {
    const file = await readCollectionConfigWithRecovery(id);
    return file ? { status: 'found', file } : { status: 'missing' };
  } catch (error) {
    if (error instanceof CanopyOperationError) {
      if (
        error.payload.kind === 'unavailable' &&
        readErrorClassification(error) === undefined
      )
        classifyError(error, 'external.service_unavailable');
      throw error;
    }
    return isMissingFileError(error)
      ? { status: 'missing' }
      : { status: 'unreadable' };
  }
}

/**
 * Read one Collection for an explicit installed-item status scope. Unlike the
 * foreground reader, this never derives authorization from the selected
 * sidebar context.
 */
export async function readCollectionConfigForContext(
  id: string,
  context: WorkspaceContext | null,
): Promise<CollectionConfigFile | null> {
  if (!resourceContextEnabled() || context === null)
    return readCollectionConfigWithRecovery(id);
  const snapshot = await resourceAccountSnapshot();
  const file = await readCollectionConfigWithRecovery(id);
  const binding = await classifyInstalledResourceBinding('collections', id);
  if (binding === 'local' && file?.collection.sharedSource)
    await assertCollectionSourceContext(file.collection.sharedSource, context);
  else
    await assertInstalledResourceContext(
      'collections',
      id,
      (remoteId): ReturnType<typeof getSharedCollectionForContext> =>
        getSharedCollectionForContext(remoteId, context),
      context,
    );
  await assertResourceAccountSnapshot(snapshot);
  return file;
}

async function assertCollectionSourceContext(
  source: NonNullable<CollectionConfig['sharedSource']>,
  context: WorkspaceContext,
): Promise<void> {
  if (source.fromPublicShare) {
    const { getPublicCollectionShareSnapshot } =
      await import('../canopy-cloud/public-share-client');
    await getPublicCollectionShareSnapshot(source.remoteId);
    await assertResourceContextForContext(
      { owner: { shareScope: 'private' } },
      context,
    );
    return;
  }
  await getSharedCollectionForContext(source.remoteId, context);
}

async function authorizeCollectionSource(
  id: string,
  source: NonNullable<CollectionConfig['sharedSource']>,
  verifyHash = false,
  context?: WorkspaceContext,
  validateCurrent?: () => Promise<void>,
  /** Throws to stop before the hosted read (CAN-4170 PR 4d). */
  checkpoint?: () => void,
  /** Aborts the hosted read, also before it is sent (CAN-4170 PR 4d). */
  signal?: AbortSignal,
): Promise<void> {
  if (source.fromPublicShare) {
    const { getPublicCollectionShareSnapshot } =
      await import('../canopy-cloud/public-share-client');
    checkpoint?.();
    const snapshot = await getPublicCollectionShareSnapshot(
      source.remoteId,
      signal,
    );
    if (
      verifyHash &&
      source.contentHash &&
      snapshot.contentHash !== source.contentHash
    ) {
      throw new Error('The shared collection changed. Open the link again.');
    }
    await recordResourceInstall(
      'collections',
      {
        id: snapshot.externalId,
        contentHash: snapshot.contentHash,
        owner: { shareScope: 'private' },
        shareScope: 'private',
      },
      [id],
      'public-share',
      context,
      validateCurrent,
    );
  } else {
    const detail = context
      ? await getSharedCollectionForContext(source.remoteId, context)
      : await getSharedCollection(source.remoteId, signal);
    if (
      verifyHash &&
      source.contentHash &&
      detail.contentHash !== source.contentHash
    )
      throw new Error('The shared collection changed. Open it again.');
    await recordResourceInstall(
      'collections',
      detail,
      [id],
      undefined,
      context,
      validateCurrent,
    );
  }
}

type CollectionSharedSource = NonNullable<CollectionConfig['sharedSource']>;

function collectionSubscriptionSourceKind(
  source: CollectionSharedSource,
): 'shared' | 'public' {
  return source.fromPublicShare === true ? 'public' : 'shared';
}

function unregisterCollectionInstall(
  id: string,
  source: CollectionSharedSource | null | undefined,
): void {
  if (!source) return;
  recordSharedItemUninstall({
    kind: 'collection',
    remoteId: source.remoteId,
    sourceKind: collectionSubscriptionSourceKind(source),
    localId: id,
  });
}

/**
 * Every Collection installed from a share, across all contexts, for the
 * one-time install subscription backfill. Reads provenance only.
 */
export async function listCollectionSharedSourcesForBackfill(): Promise<
  Array<{ id: string; sharedSource: CollectionSharedSource }>
> {
  const index = await withCollectionStoreLock(() =>
    readCollectionIndexUnfiltered('all'),
  );
  const installs: Array<{ id: string; sharedSource: CollectionSharedSource }> =
    [];
  for (const entry of index.collections) {
    // One unreadable Collection must not hide the others.
    const sharedSource = await readCollectionConfigWithRecovery(entry.id).then(
      (file) => file?.collection.sharedSource,
      (error: unknown) => {
        // A store outage fails the backfill, which then runs again.
        throwOutage(error);
        return undefined;
      },
    );
    if (sharedSource) installs.push({ id: entry.id, sharedSource });
  }
  return installs;
}

export async function readCollectionConfig(
  id: string,
  /** Throws to stop before each hosted read (CAN-4170 PR 4d). */
  checkpoint?: () => void,
  /** Aborts each hosted read, also before it is sent (CAN-4170 PR 4d). */
  signal?: AbortSignal,
): Promise<CollectionConfigFile | null> {
  if (!resourceContextEnabled()) return readCollectionConfigWithRecovery(id);
  const snapshot = await resourceContextSnapshot();
  await assertInstalledResourceContext(
    'collections',
    id,
    (remoteId) => getSharedCollection(remoteId, signal),
    undefined,
    checkpoint,
    signal,
  );
  const file = await readCollectionConfigWithRecovery(id);
  if (file?.collection.sharedSource) {
    checkpoint?.();
    await authorizeCollectionSource(
      id,
      file.collection.sharedSource,
      undefined,
      undefined,
      // Checked again just before the receipt it refreshes is written.
      checkpoint
        ? (): Promise<void> => {
            checkpoint();
            return Promise.resolve();
          }
        : undefined,
      checkpoint,
      signal,
    );
  }
  await assertResourceContextSnapshot(snapshot);
  return file;
}

/** Complete local snapshot for editing, duplication and removal; no network fetch. */
export async function readLocalCollectionSnapshot(
  id: string,
  context?: WorkspaceContext,
): Promise<CollectionConfigFile | null> {
  const contextSnapshot =
    resourceContextEnabled() && context === undefined
      ? await resourceContextSnapshot()
      : undefined;
  const accountSnapshot =
    resourceContextEnabled() && context !== undefined
      ? await resourceAccountSnapshot()
      : undefined;
  const file = await readCollectionConfigWithRecovery(id);
  const binding = await classifyInstalledResourceBinding('collections', id);
  if (binding === 'installed' || !file?.collection.sharedSource)
    await assertLocalCollectionManagementContext(id, context);
  // A source without a receipt cannot silently become local ownership when
  // context enforcement is active. Foreground management repairs its receipt;
  // explicit inventory reads authorize without mutating the selected context.
  if (
    resourceContextEnabled() &&
    binding === 'local' &&
    file?.collection.sharedSource
  )
    if (context === undefined)
      await authorizeCollectionSource(id, file.collection.sharedSource);
    else
      await assertCollectionSourceContext(
        file.collection.sharedSource,
        context,
      );
  if (contextSnapshot !== undefined)
    await assertResourceContextSnapshot(contextSnapshot);
  if (accountSnapshot !== undefined)
    await assertResourceAccountSnapshot(accountSnapshot);
  return file;
}

export async function readCollectionIndex(): Promise<CollectionIndexFile> {
  const index = await readListedCollectionIndex();
  if (!resourceContextEnabled()) return index;
  const snapshot = await resourceContextSnapshot();
  const allowed = await Promise.all(
    index.collections.map(async (entry): Promise<boolean> => {
      try {
        return (await readLocalCollectionSnapshot(entry.id)) !== null;
      } catch (error) {
        throwOutage(error);
        return false;
      }
    }),
  );
  await assertResourceContextSnapshot(snapshot);
  return {
    ...index,
    collections: index.collections.filter((_entry, i) => allowed[i]),
  };
}

function isUnreadableConfig(error: unknown): boolean {
  return (
    error instanceof SyntaxError ||
    (error instanceof Error && 'code' in error && error.code === 'ENOENT') ||
    (error instanceof Error &&
      error.message.startsWith('Invalid Collection config'))
  );
}

/** Read one Collection through the context-independent Personal sync view. */
export async function readPersonalCollectionConfig(
  id: string,
): Promise<CollectionConfigFile | null> {
  let file: CollectionConfigFile | null;
  try {
    file = await readCollectionConfigWithRecovery(id);
  } catch (error) {
    if (isUnreadableConfig(error)) return null;
    throw error;
  }
  if (!file) return null;
  const origin = await classifyInstalledResourceOrigin('collections', id);
  if (origin === 'excluded') return null;
  if (
    resourceContextEnabled() &&
    origin === 'local' &&
    file.collection.sharedSource
  ) {
    return null;
  }
  return file;
}

/** Read the Collection index through the Personal sync view. */
export async function readPersonalCollectionIndex(): Promise<CollectionIndexFile> {
  const index = await readListedCollectionIndex();
  const allowed = await Promise.all(
    index.collections.map(
      async (entry) => (await readPersonalCollectionConfig(entry.id)) !== null,
    ),
  );
  return {
    ...index,
    collections: index.collections.filter((_entry, index) => allowed[index]),
  };
}

/** Collection inventory for a caller-selected status scope. */
export async function readCollectionIndexForContext(
  context?: WorkspaceContext | null,
): Promise<CollectionIndexFile> {
  if (context === undefined || context === null || !resourceContextEnabled())
    return readCollectionIndex();
  const snapshot = await resourceAccountSnapshot();
  const index = await readListedCollectionIndex();
  const allowed = await Promise.all(
    index.collections.map(async (entry): Promise<boolean> => {
      try {
        return (await readLocalCollectionSnapshot(entry.id, context)) !== null;
      } catch (error) {
        throwOutage(error);
        return false;
      }
    }),
  );
  await assertResourceAccountSnapshot(snapshot);
  return {
    ...index,
    collections: index.collections.filter((_entry, index) => allowed[index]),
  };
}

async function saveCollectionConfigUnlocked(
  input: Partial<CollectionConfig> & { name: string },
  onPrepared?: (collection: CollectionConfig) => void,
  guard?: CollectionSaveGuard,
  context?: WorkspaceContext,
): Promise<CollectionConfig> {
  // Complete desktop snapshots also carry their read revision. Legacy callers
  // that omit it retain their compatibility API; new editors must echo it.
  const mutationGuard: CollectionSaveGuard | undefined =
    guard ??
    (input.id && input.revision
      ? { expectedRevision: input.revision }
      : undefined);
  const now = new Date().toISOString();
  const id = input.id || randomUUID();
  if (!SAFE_ID_RE.test(id)) {
    throw new Error(`Invalid Collection id: ${id}`);
  }
  if (!input.name || !input.name.trim()) {
    throw new Error('Collection name is required');
  }
  const existing = input.id
    ? await readCollectionConfigUnfiltered(input.id)
    : null;

  if (mutationGuard && input.id) {
    if (!existing)
      throw new CollectionMutationError('not_found', 'Collection not found.');
    if (
      !mutationGuard.expectedRevision ||
      existing.collection.revision !== mutationGuard.expectedRevision
    )
      throw new CollectionMutationError(
        'conflict',
        'Collection changed. Reload it before saving.',
      );
  }
  const remote = input.remote ?? existing?.collection.remote;
  const sharedSource = input.sharedSource ?? existing?.collection.sharedSource;
  // CAN-5239: set once, on the copy's first save. A re-save keeps a stored
  // valid date; an unknown one (missing, null, not a date) stays absent, so no
  // value the core contract rejects is written. A caller's date never wins;
  // the daemon applies the same rule to what it stores.
  const storedCreatedAt = existing?.collection.createdAt;
  const createdAt = existing
    ? typeof storedCreatedAt === 'string' &&
      parseInstalledAt(storedCreatedAt) !== undefined
      ? storedCreatedAt
      : undefined
    : now;
  const collection: CollectionConfig = {
    revision: randomUUID(),
    id,
    name: input.name.trim(),
    description: input.description ?? '',
    skills: Array.isArray(input.skills) ? input.skills : [],
    plugins: Array.isArray(input.plugins) ? input.plugins : [],
    mcpServers: Array.isArray(input.mcpServers) ? input.mcpServers : [],
    ...(createdAt === undefined ? {} : { createdAt }),
    updatedAt: now,
    ...(remote ? { remote } : {}),
    ...(sharedSource ? { sharedSource } : {}),
  };

  for (const skill of collection.skills) {
    if (
      typeof skill.sourceId !== 'string' ||
      typeof skill.skillName !== 'string'
    ) {
      throw new Error('Invalid skill reference in Collection');
    }
  }
  for (const plugin of collection.plugins) {
    if (
      typeof plugin.marketplaceId !== 'string' ||
      typeof plugin.pluginName !== 'string'
    ) {
      throw new Error('Invalid plugin reference in Collection');
    }
  }
  for (const mcpServer of collection.mcpServers) {
    if (
      typeof mcpServer.serverId !== 'string' ||
      typeof mcpServer.configId !== 'string' ||
      !SAFE_ID_RE.test(mcpServer.serverId) ||
      !SAFE_ID_RE.test(mcpServer.configId)
    ) {
      throw new Error('Invalid MCP server reference in Collection');
    }
  }

  mutationGuard?.validatePrepared?.(collection);
  onPrepared?.(collection);
  if (resourceContextEnabled()) {
    mutationGuard?.checkpoint?.();
    const snapshot =
      context === undefined ? await resourceContextSnapshot() : undefined;
    const accountSnapshot =
      context === undefined ? undefined : await resourceAccountSnapshot();
    if (input.id)
      if (context === undefined)
        await readCollectionConfig(
          input.id,
          mutationGuard?.checkpoint,
          mutationGuard?.signal,
        );
      else await readCollectionConfigForContext(input.id, context);
    else
      await assertInstalledResourceContext(
        'collections',
        id,
        context === undefined
          ? (remoteId): ReturnType<typeof getSharedCollection> =>
              getSharedCollection(remoteId, mutationGuard?.signal)
          : (remoteId): ReturnType<typeof getSharedCollectionForContext> =>
              getSharedCollectionForContext(remoteId, context),
        context,
        mutationGuard?.checkpoint,
        mutationGuard?.signal,
      );
    if (sharedSource) {
      mutationGuard?.checkpoint?.();
      if (context !== undefined)
        await assertCollectionSourceContext(sharedSource, context);
      await authorizeCollectionSource(
        id,
        sharedSource,
        !existing,
        context,
        mutationGuard?.assertCurrent,
        mutationGuard?.checkpoint,
        mutationGuard?.signal,
      );
    }
    if (snapshot !== undefined) await assertResourceContextSnapshot(snapshot);
    if (accountSnapshot !== undefined)
      await assertResourceAccountSnapshot(accountSnapshot);
  }

  // The daemon writes only while the stored config is still the one every
  // decision above was made on, and restores both files if a write fails.
  const expectedRevision = existing?.collection.revision;
  const result = await store(
    OP_SAVE,
    true,
    (session) =>
      session.instruction(OP_SAVE, {
        kind: 'write',
        collection: { ...collection },
        expected:
          expectedRevision === undefined
            ? { kind: 'absent' }
            : { kind: 'revision', revision: expectedRevision },
      }),
    // The guard's last checks, once the daemon session is ready. Not again
    // after the write: an update's guard rereads this Collection and would
    // reject its own new revision. A cancellation after this is not sent to
    // the daemon; the caller gets the daemon's answer.
    async () => {
      mutationGuard?.checkpoint?.();
      mutationGuard?.signal?.throwIfAborted();
      await mutationGuard?.assertCurrent?.();
      await assertMutationContext();
      await mutationGuard?.beforeRename?.();
    },
  );
  if (result.kind !== 'write') throw unexpectedAnswer();
  noteInventory(result.inventoryChanged);

  // Only an install or update names its source; a local edit carries it over.
  if (input.sharedSource) {
    recordSharedItemInstall({
      kind: 'collection',
      remoteId: input.sharedSource.remoteId,
      sourceKind: collectionSubscriptionSourceKind(input.sharedSource),
      contentHash: input.sharedSource.contentHash ?? null,
      localId: id,
    });
  }

  return result.collection;
}

async function deleteCollectionConfigUnlocked(
  id: string,
  context?: WorkspaceContext,
  validateCurrent?: () => Promise<void>,
  expectedRevision?: string,
): Promise<void> {
  if (!id || !SAFE_ID_RE.test(id)) {
    throw new Error(`Invalid Collection id: ${id}`);
  }
  if (resourceContextEnabled()) await readLocalCollectionSnapshot(id, context);
  if (resourceContextEnabled() && context !== undefined)
    await readLocalCollectionSnapshot(id, context);
  // The daemon reads the install source before the file goes (an unreadable
  // file never blocks the delete) and refuses when the index is unreadable.
  const result = await store(
    OP_DELETE,
    true,
    (session) =>
      session.instruction(OP_DELETE, {
        kind: 'delete',
        id,
        expected:
          expectedRevision === undefined
            ? { kind: 'any' }
            : { kind: 'revision', revision: expectedRevision },
      }),
    // The last checks, once the daemon session is ready.
    async () => {
      await assertMutationContext();
      await validateCurrent?.();
    },
  );
  if (result.kind !== 'delete') throw unexpectedAnswer();
  noteInventory(result.inventoryChanged);
  unregisterCollectionInstall(id, result.sharedSource);
}

export function saveCollectionConfig(
  input: Partial<CollectionConfig> & { name: string },
  onPrepared?: (collection: CollectionConfig) => void,
  guard?: CollectionSaveGuard,
): Promise<CollectionConfig> {
  return withCollectionStoreLock(() =>
    saveCollectionConfigUnlocked(input, onPrepared, guard),
  );
}

/** Save through an explicit admitted workspace scope, independent of the sidebar. */
export function saveCollectionConfigForContext(
  input: Partial<CollectionConfig> & { name: string },
  context: WorkspaceContext,
  onPrepared?: (collection: CollectionConfig) => void,
  guard?: CollectionSaveGuard,
): Promise<CollectionConfig> {
  return withCollectionStoreLock(
    () => saveCollectionConfigUnlocked(input, onPrepared, guard, context),
    context,
  );
}

/** Persist the author-side cloud link beside a local Collection. */
export function writeCollectionRemoteMetadata(
  id: string,
  remote: ShareRemoteMetadata,
): Promise<boolean> {
  return withCollectionStoreLock(async () => {
    const result = await store(
      OP_SAVE,
      true,
      (session) =>
        session.instruction(OP_SAVE, {
          kind: 'remoteSet',
          id,
          remote: { ...remote },
        }),
      // The context again once the daemon session is ready.
      assertMutationContext,
    );
    if (result.kind !== 'remoteSet') throw unexpectedAnswer();
    noteInventory(result.inventoryChanged);
    return result.found;
  });
}

/** Clear every local Collection linked to the deleted cloud share. */
export function clearCollectionRemoteMetadataByRemoteId(
  remoteId: string,
): Promise<number> {
  return withCollectionStoreLock(async () => {
    const result = await store(
      OP_SAVE,
      true,
      (session) =>
        session.instruction(OP_SAVE, { kind: 'remoteClear', remoteId }),
      assertMutationContext,
    );
    if (result.kind !== 'remoteClear') throw unexpectedAnswer();
    noteInventory(result.inventoryChanged);
    return result.count;
  });
}

export function deleteCollectionConfig(
  id: string,
  guard?: Pick<CollectionSaveGuard, 'expectedRevision'>,
  validateCurrent?: () => Promise<void>,
): Promise<void> {
  // A guarded delete is checked under the daemon's queue: a missing row is
  // not_found, another revision (or none expected) a conflict.
  return withCollectionStoreLock(() =>
    deleteCollectionConfigUnlocked(
      id,
      undefined,
      validateCurrent,
      guard ? guard.expectedRevision || '-' : undefined,
    ),
  );
}

/** Delete through an explicit admitted workspace scope, independent of the sidebar. */
export function deleteCollectionConfigForContext(
  id: string,
  context: WorkspaceContext,
  validateCurrent?: () => Promise<void>,
): Promise<void> {
  return withCollectionStoreLock(
    () => deleteCollectionConfigUnlocked(id, context, validateCurrent),
    context,
  );
}

export type CollectionStoredBytesState =
  | { status: 'missing' }
  | { status: 'readable' }
  | { status: 'corrupt'; storedBytesHash: string }
  | { status: 'unreadable' };

/**
 * The local management read of a config's bytes. With resource context
 * enforcement on it answers `unreadable` before reading anything: the hash
 * delete is refused there, and a failed source authorization must not answer
 * a digest.
 */
export async function readCollectionStoredBytesState(
  id: string,
): Promise<CollectionStoredBytesState> {
  if (resourceContextEnabled()) return { status: 'unreadable' };
  const result = await store(OP_GET, false, (session) =>
    session.query(OP_GET, { id, read: 'bytesState' }),
  );
  if (result.status !== 'bytesState') throw unexpectedAnswer();
  return result.state;
}

/**
 * Deletes a config that cannot be read, only while its bytes still have
 * `storedBytesHash`. With resource context enforcement on, every delete reads
 * the local snapshot first, which these bytes fail, so this one is `refused`
 * as the others are.
 */
export function deleteCorruptCollectionConfig(
  id: string,
  storedBytesHash: string,
): Promise<
  'deleted' | 'missing' | 'readable' | 'unreadable' | 'changed' | 'refused'
> {
  return withCollectionStoreLock(async () => {
    // Before any read, so a refused caller learns nothing about the bytes.
    if (resourceContextEnabled()) return 'refused';
    const result = await store(OP_DELETE, true, (session) =>
      session.instruction(OP_DELETE, { kind: 'corrupt', id, storedBytesHash }),
    );
    if (result.kind !== 'corrupt') throw unexpectedAnswer();
    noteInventory(result.inventoryChanged);
    if (result.outcome === 'deleted')
      unregisterCollectionInstall(id, result.sharedSource);
    return result.outcome;
  });
}

/**
 * The install source a delete sent to the daemon unregisters once it deleted
 * the Collection (CAN-9911 S-E1). Only bookkeeping: since the S-E2 cutover the
 * daemon checks the resource context, and main checks nothing before the send.
 */
export async function readCollectionSharedSource(
  id: string,
): Promise<CollectionSharedSource | null> {
  const file = await readCollectionConfigWithRecovery(id).catch(() => null);
  return file?.collection.sharedSource ?? null;
}

/**
 * After a delete the daemon was sent (CAN-9911 S-E1): subscribers re-read,
 * and a deleted install's shared item subscription is dropped.
 */
export function noteCollectionEntryDeleteInDaemon(
  id: string,
  deletedSource: CollectionSharedSource | null | undefined,
): void {
  noteInventory(true);
  unregisterCollectionInstall(id, deletedSource);
}

/** After an upsert the daemon was sent (CAN-9911 S-E2): subscribers re-read. */
export function noteCollectionEntryWriteInDaemon(): void {
  noteInventory(true);
}

/** Only a main-owned aborted install may remove its exact local write. No cloud grant is needed. */
export function rollbackNewCollectionInstall(
  expected: CollectionConfig,
  initial?: CollectionConfig,
): Promise<void> {
  return withCollectionStoreLock(async () => {
    // Each write mints a new revision, so the stored revision names the
    // write that made it (the stored key order can differ from `expected`).
    const ownRevisions = [
      expected.revision,
      initial?.id === expected.id ? initial.revision : undefined,
    ].filter((revision): revision is string => !!revision);
    const changed = new Error(
      'Collection changed during installation; cleanup was not applied.',
    );
    const file = await readCollectionConfigUnfiltered(expected.id);
    if (
      ownRevisions.length === 0 ||
      (file && !ownRevisions.includes(file.collection.revision ?? ''))
    )
      throw changed;
    const { createResourceInstallReceiptsStore } =
      await import('../lib/resource-install-receipts');
    const binding = await createResourceInstallReceiptsStore(
      'collection-install-rollback',
    ).findLocal('collections', expected.id);
    if (binding) {
      await createResourceInstallReceiptsStore(
        binding.accountId,
      ).rollbackInstall(
        { ...binding.receipt, localResourceIds: [expected.id] },
        undefined,
      );
    }
    // The collection is already indexed, so an edit can land during the
    // awaits above. The daemon removes the file only while it is still this
    // install's own write; a foreground read restores the receipt alias of a
    // collection that is kept.
    const result = await store(OP_DELETE, true, (session) =>
      session.instruction(OP_DELETE, {
        kind: 'rollback',
        id: expected.id,
        acceptedRevisions: ownRevisions,
      }),
    );
    if (result.kind !== 'rollback') throw unexpectedAnswer();
    noteInventory(result.inventoryChanged);
    unregisterCollectionInstall(expected.id, expected.sharedSource);
  });
}
