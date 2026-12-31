import { createHash, randomUUID } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  CatalogCollectionRevisionSchema,
  CatalogCollectionStoreConfigSchema,
  CatalogCollectionStoreIdSchema,
  CatalogCollectionStoreIndexEntrySchema,
  type CatalogCollectionStoreBytesState,
  type CatalogCollectionStoreConfig,
  type CatalogCollectionStoreCorruptDeleteOutcome,
  type CatalogCollectionStoreIndexEntry,
} from '@canopy/protocol/canopy-core';
import { parseCollectionIndexSharedSource } from '@canopy/protocol/collections';
import {
  normalizeInstalledAt,
  parseInstalledAt,
} from '@canopy/protocol/installed-items';
import {
  parseShareRemoteMetadata,
  type ShareRemoteMetadata,
} from '@canopy/protocol/sharing';

export interface CollectionStoreIndexFile {
  version: 2;
  entrySchema?: 2;
  memberCountsSchema?: 1;
  authorLinkSchema?: 1;
  collections: CatalogCollectionStoreIndexEntry[];
}

export interface CollectionStoreConfigFile {
  version: 2;
  collection: CatalogCollectionStoreConfig;
}

interface LegacyBundle {
  id: string;
  name: string;
  description?: unknown;
  skills?: unknown;
  plugins?: unknown;
  mcpServers?: unknown;
  createdAt?: string;
  updatedAt: string;
}

export interface CollectionStoreDiskPlatform {
  flushDirectory(directory: string): Promise<unknown>;
}

export interface CollectionStoreOptions {
  dataRoot: string;
  platform: CollectionStoreDiskPlatform;
  assertMutable?: (id: string, reservation?: string) => Promise<void>;
  warn?: (message: string) => void;
  now?: () => Date;
}

export class CollectionStoreRefusal extends Error {
  constructor(
    readonly code:
      | 'conflict'
      | 'not_found'
      | 'invalid'
      | 'index_rebuilding'
      | 'rollback_changed',
    message: string,
  ) {
    super(message);
    this.name = 'CollectionStoreRefusal';
  }
}

export type CollectionStoreConfigRead =
  | { status: 'found'; collection: CatalogCollectionStoreConfig }
  | { status: 'missing' }
  | {
      status: 'failed';
      errorName: 'SyntaxError' | 'TypeError' | 'Error';
      errno: string | null;
      message: string;
    };

export type CollectionStoreExpectation =
  | { kind: 'absent' }
  | { kind: 'revision'; revision: string };

const SAFE_ID_RE = /^[a-f0-9-]+$/;
const COLLECTION_CONFIG_FILE_RE = /^collection-([a-f0-9-]+)\.json$/;
const LEGACY_BUNDLE_FILE_RE = /^bundle-([a-f0-9-]+)\.json$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errnoOf(error: unknown): string | null {
  return isRecord(error) && typeof error.code === 'string' ? error.code : null;
}

function isErrno(error: unknown): boolean {
  return errnoOf(error) !== null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_ATTEMPTS = 5;

async function renameWithRetry(
  from: string,
  to: string,
  beforeAttempt?: () => void,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      beforeAttempt?.();
      await rename(from, to);
      return;
    } catch (error) {
      const code = errnoOf(error);
      if (
        attempt >= RENAME_ATTEMPTS ||
        code === null ||
        !RENAME_RETRY_CODES.has(code)
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}

function toIndexEntry(
  collection: CatalogCollectionStoreConfig,
  includeCreatedAt = false,
): CatalogCollectionStoreIndexEntry {
  const createdAt = includeCreatedAt
    ? normalizeInstalledAt(collection.createdAt)
    : undefined;
  const sharedSource = parseCollectionIndexSharedSource(
    collection.sharedSource,
  );
  return {
    id: collection.id,
    name: collection.name,
    description: collection.description,
    ...(createdAt ? { createdAt } : {}),
    updatedAt: collection.updatedAt,
    ...(collection.revision ? { revision: collection.revision } : {}),
    skillCount: new Set(
      collection.skills.map((ref) =>
        JSON.stringify([ref.sourceId, ref.skillName]),
      ),
    ).size,
    pluginCount: new Set(
      collection.plugins.map((ref) =>
        JSON.stringify([ref.marketplaceId, ref.pluginName.toLowerCase()]),
      ),
    ).size,
    mcpServerCount: new Set(
      collection.mcpServers.map((ref) =>
        JSON.stringify([ref.serverId, ref.configId]),
      ),
    ).size,
    hasExistingShare: Boolean(collection.remote),
    ...(collection.remote ? { remote: collection.remote } : {}),
    ...(collection.sharedSource !== undefined ? { hasSharedSource: true } : {}),
    ...(sharedSource ? { sharedSource } : {}),
  };
}

function withStoredCreatedAt(
  row: CatalogCollectionStoreIndexEntry,
  stored: CatalogCollectionStoreIndexEntry,
): CatalogCollectionStoreIndexEntry {
  return stored.createdAt === undefined
    ? row
    : { ...row, createdAt: stored.createdAt };
}

function isValidRevision(revision: unknown): boolean {
  return (
    revision === undefined ||
    (typeof revision === 'string' &&
      revision.trim().length > 0 &&
      revision.length <= 256)
  );
}

function isListableRow(row: CatalogCollectionStoreIndexEntry): boolean {
  const fields: Record<string, unknown> = { ...row };
  return (
    ['id', 'name', 'description', 'updatedAt'].every(
      (key) => typeof fields[key] === 'string',
    ) &&
    ['skillCount', 'pluginCount', 'mcpServerCount'].every(
      (key) => typeof fields[key] === 'number',
    ) &&
    isValidRevision(fields.revision)
  );
}

interface MemberSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

function membersOf<T>(schema: MemberSchema<T>, value: unknown): T[] {
  if (!Array.isArray(value)) return [];
  const members: T[] = [];
  for (const member of value) {
    const parsed = schema.safeParse(member);
    if (parsed.success) members.push(parsed.data);
  }
  return members;
}

function fromLegacyBundle(bundle: LegacyBundle): CatalogCollectionStoreConfig {
  const { shape } = CatalogCollectionStoreConfigSchema;
  return {
    id: bundle.id,
    name: bundle.name,
    description:
      typeof bundle.description === 'string' ? bundle.description : '',
    skills: membersOf(shape.skills.element, bundle.skills),
    plugins: membersOf(shape.plugins.element, bundle.plugins),
    mcpServers: membersOf(shape.mcpServers.element, bundle.mcpServers),
    ...(bundle.createdAt === undefined ? {} : { createdAt: bundle.createdAt }),
    updatedAt: bundle.updatedAt,
  };
}

function isConfigParseFailure(error: unknown, id: string): boolean {
  return (
    error instanceof SyntaxError ||
    error instanceof TypeError ||
    (error instanceof Error &&
      error.message === `Invalid Collection config for ${id}`)
  );
}

function indexSchemaComplete(index: CollectionStoreIndexFile): boolean {
  return (
    index.entrySchema === 2 &&
    index.memberCountsSchema === 1 &&
    index.authorLinkSchema === 1
  );
}

const COMPLETE_SCHEMA = {
  entrySchema: 2 as const,
  memberCountsSchema: 1 as const,
  authorLinkSchema: 1 as const,
};

function isStoreId(id: string): boolean {
  return CatalogCollectionStoreIdSchema.safeParse(id).success;
}

function assertSafeId(id: string): void {
  if (!id || !SAFE_ID_RE.test(id))
    throw new CollectionStoreRefusal('invalid', `Invalid Collection id: ${id}`);
}

export function assertPreparedCollection(
  collection: CatalogCollectionStoreConfig,
): void {
  assertSafeId(collection.id);
  if (typeof collection.name !== 'string' || !collection.name.trim())
    throw new CollectionStoreRefusal('invalid', 'Collection name is required');
  if (
    !Array.isArray(collection.skills) ||
    !Array.isArray(collection.plugins) ||
    !Array.isArray(collection.mcpServers) ||
    typeof collection.description !== 'string' ||
    typeof collection.updatedAt !== 'string' ||
    !CatalogCollectionRevisionSchema.safeParse(collection.revision).success
  )
    throw new CollectionStoreRefusal('invalid', 'Invalid Collection config');
  for (const skill of collection.skills) {
    if (
      !isRecord(skill) ||
      typeof skill.sourceId !== 'string' ||
      typeof skill.skillName !== 'string'
    )
      throw new CollectionStoreRefusal(
        'invalid',
        'Invalid skill reference in Collection',
      );
  }
  for (const plugin of collection.plugins) {
    if (
      !isRecord(plugin) ||
      typeof plugin.marketplaceId !== 'string' ||
      typeof plugin.pluginName !== 'string'
    )
      throw new CollectionStoreRefusal(
        'invalid',
        'Invalid plugin reference in Collection',
      );
  }
  for (const mcpServer of collection.mcpServers) {
    if (
      !isRecord(mcpServer) ||
      typeof mcpServer.serverId !== 'string' ||
      typeof mcpServer.configId !== 'string' ||
      !SAFE_ID_RE.test(mcpServer.serverId) ||
      !SAFE_ID_RE.test(mcpServer.configId)
    )
      throw new CollectionStoreRefusal(
        'invalid',
        'Invalid MCP server reference in Collection',
      );
  }
}

interface StoreCall {
  inventoryChanged: boolean;
}

export interface CollectionStore {
  readIndex(
    view: 'listed' | 'all',
    signal?: AbortSignal,
  ): Promise<{
    index: CollectionStoreIndexFile;
    inventoryChanged: boolean;
  }>;
  readConfig(
    id: string,
    recoverLegacy: boolean,
    signal?: AbortSignal,
  ): Promise<{ read: CollectionStoreConfigRead; inventoryChanged: boolean }>;
  readBytesState(id: string): Promise<CatalogCollectionStoreBytesState>;
  write(
    collection: CatalogCollectionStoreConfig,
    expected: CollectionStoreExpectation,
    signal?: AbortSignal,
    reservation?: string,
  ): Promise<{
    collection: CatalogCollectionStoreConfig;
    inventoryChanged: boolean;
  }>;
  setRemote(
    id: string,
    remote: ShareRemoteMetadata,
    signal?: AbortSignal,
  ): Promise<{ found: boolean; inventoryChanged: boolean }>;
  clearRemoteByRemoteId(
    remoteId: string,
    signal?: AbortSignal,
  ): Promise<{ count: number; inventoryChanged: boolean }>;
  delete(
    id: string,
    expected: { kind: 'any' } | { kind: 'revision'; revision: string },
    signal?: AbortSignal,
    reservation?: string,
  ): Promise<{
    sharedSource: NonNullable<
      CatalogCollectionStoreConfig['sharedSource']
    > | null;
    inventoryChanged: boolean;
  }>;
  deleteCorrupt(
    id: string,
    storedBytesHash: string,
    signal?: AbortSignal,
  ): Promise<{
    outcome: CatalogCollectionStoreCorruptDeleteOutcome;
    sharedSource: NonNullable<
      CatalogCollectionStoreConfig['sharedSource']
    > | null;
    inventoryChanged: boolean;
  }>;
  rollback(
    id: string,
    acceptedRevisions: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ removed: boolean; inventoryChanged: boolean }>;
}

export function createCollectionStore(
  options: CollectionStoreOptions,
): CollectionStore {
  const collectionsDir = join(options.dataRoot, 'collections');
  const indexPath = join(collectionsDir, 'index.json');
  const bundlesDir = join(options.dataRoot, 'bundles');
  const configPath = (id: string): string =>
    join(collectionsDir, `collection-${id}.json`);
  const warn =
    options.warn ?? ((message: string): void => process.emitWarning(message));
  const now = options.now ?? ((): Date => new Date());

  let indexReconciled = false;
  let rebuildIncomplete = false;
  let tail: Promise<unknown> = Promise.resolve();
  let activeSignal: AbortSignal | undefined;

  function queued<T>(
    work: (call: StoreCall) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const result = tail.then(async () => {
      signal?.throwIfAborted();
      activeSignal = signal;
      try {
        return await work({ inventoryChanged: false });
      } finally {
        activeSignal = undefined;
      }
    });
    tail = result.catch(() => undefined);
    return result;
  }

  function assertWanted(): void {
    activeSignal?.throwIfAborted();
  }

  async function writeDurably(
    path: string,
    text: string,
    cancellable = true,
    onRenamed?: () => void,
  ): Promise<void> {
    const directory = dirname(path);
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, `.${basename(path)}-${randomUUID()}.tmp`);
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(text, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await renameWithRetry(
        temporary,
        path,
        cancellable ? assertWanted : undefined,
      );
      onRenamed?.();
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    await options.platform.flushDirectory(directory);
  }

  async function writeIndexFile(
    call: StoreCall,
    collections: CatalogCollectionStoreIndexEntry[],
    complete = true,
    cancellable = true,
  ): Promise<void> {
    const payload: CollectionStoreIndexFile = {
      version: 2,
      ...(complete ? COMPLETE_SCHEMA : {}),
      collections,
    };
    await writeDurably(
      indexPath,
      JSON.stringify(payload, null, 2),
      cancellable,
    );
    call.inventoryChanged = true;
  }

  async function restoreIndexFile(
    call: StoreCall,
    index: CollectionStoreIndexFile,
  ): Promise<void> {
    await writeDurably(indexPath, JSON.stringify(index, null, 2), false);
    call.inventoryChanged = true;
  }

  async function writeConfigFile(
    collection: CatalogCollectionStoreConfig,
    onWriteStarted?: () => void,
  ): Promise<CollectionStoreConfigFile> {
    const payload: CollectionStoreConfigFile = { version: 2, collection };
    await writeDurably(
      configPath(collection.id),
      JSON.stringify(payload, null, 2),
      true,
      onWriteStarted,
    );
    return payload;
  }

  type IndexRead =
    | { status: 'ok'; index: CollectionStoreIndexFile }
    | { status: 'missing' }
    | { status: 'damaged' | 'newer' };

  async function readIndexFile(): Promise<IndexRead> {
    let raw: string;
    try {
      raw = await readFile(indexPath, 'utf8');
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return { status: 'missing' };
      throw new Error(`Unreadable collections/index.json: ${messageOf(error)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { status: 'damaged' };
    }
    if (
      isRecord(parsed) &&
      typeof parsed.version === 'number' &&
      parsed.version > 2
    )
      return { status: 'newer' };
    if (
      !isRecord(parsed) ||
      parsed.version !== 2 ||
      !Array.isArray(parsed.collections)
    )
      return { status: 'damaged' };
    const collections: CatalogCollectionStoreIndexEntry[] = [];
    for (const raw of parsed.collections) {
      if (!isRecord(raw)) continue;
      const {
        sharedSource: rawSource,
        remote: rawRemote,
        createdAt: rawCreatedAt,
        ...rest
      } = raw;
      const sharedSource = parseCollectionIndexSharedSource(rawSource);
      const remote = parseShareRemoteMetadata(rawRemote);
      const row = CatalogCollectionStoreIndexEntrySchema.safeParse({
        ...rest,
        ...(typeof rawCreatedAt === 'string'
          ? { createdAt: rawCreatedAt }
          : {}),
        ...(remote ? { remote } : {}),
        ...(rawSource !== undefined || rest.hasSharedSource
          ? { hasSharedSource: true }
          : {}),
        ...(sharedSource ? { sharedSource } : {}),
      });
      if (row.success) collections.push(row.data);
    }
    return {
      status: 'ok',
      index: {
        version: 2,
        ...(parsed.entrySchema === 2 ? { entrySchema: 2 as const } : {}),
        ...(parsed.memberCountsSchema === 1
          ? { memberCountsSchema: 1 as const }
          : {}),
        ...(parsed.authorLinkSchema === 1
          ? { authorLinkSchema: 1 as const }
          : {}),
        collections,
      },
    };
  }

  async function listLegacyBundleIds(): Promise<string[] | null> {
    const listed = await readLegacyBundleIndexIds();
    let entries: Dirent[] = [];
    try {
      entries = await readdir(bundlesDir, { withFileTypes: true });
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') throw error;
    }
    const files = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort()
      .flatMap((name) => {
        const id = LEGACY_BUNDLE_FILE_RE.exec(name)?.[1];
        return id ? [id] : [];
      });
    if (!listed && files.length === 0) return null;
    return [...new Set([...(listed ?? []), ...files])];
  }

  async function readLegacyBundleIndexIds(): Promise<string[] | null> {
    let raw: string;
    try {
      raw = await readFile(join(bundlesDir, 'index.json'), 'utf8');
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.bundles)
    )
      return [];
    return parsed.bundles.flatMap((entry) =>
      isRecord(entry) && typeof entry.id === 'string' ? [entry.id] : [],
    );
  }

  async function configExists(id: string): Promise<boolean> {
    try {
      await lstat(configPath(id));
      return true;
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return false;
      throw error;
    }
  }

  async function readLegacyBundleConfig(
    id: string,
  ): Promise<CatalogCollectionStoreConfig | null> {
    try {
      if (!isStoreId(id)) throw new Error(`Invalid bundle id ${id}`);
      const raw = await readFile(join(bundlesDir, `bundle-${id}.json`), 'utf8');
      const parsed: unknown = JSON.parse(raw);
      const bundle = isRecord(parsed) ? parsed.bundle : undefined;
      if (
        !isRecord(parsed) ||
        parsed.version !== 1 ||
        !isRecord(bundle) ||
        bundle.id !== id ||
        typeof bundle.name !== 'string' ||
        typeof bundle.updatedAt !== 'string'
      )
        throw new Error(`Invalid bundle config for ${id}`);
      const collection = fromLegacyBundle({
        id,
        name: bundle.name,
        description: bundle.description,
        skills: bundle.skills,
        plugins: bundle.plugins,
        mcpServers: bundle.mcpServers,
        ...(typeof bundle.createdAt === 'string'
          ? { createdAt: bundle.createdAt }
          : {}),
        updatedAt: bundle.updatedAt,
      });
      if (!isListableRow(toIndexEntry(collection)))
        throw new Error(`Bundle config for ${id} has no listable row`);
      if (!CatalogCollectionStoreConfigSchema.safeParse(collection).success)
        throw new Error(`Bundle config for ${id} does not convert`);
      return collection;
    } catch (error) {
      if (isErrno(error) && errnoOf(error) !== 'ENOENT') throw error;
      warn(
        `Skipping malformed legacy bundle config ${id}: ${messageOf(error)}`,
      );
      return null;
    }
  }

  async function migrateLegacyBundles(
    call: StoreCall,
  ): Promise<CollectionStoreIndexFile> {
    const ids = await listLegacyBundleIds();
    if (!ids) return { version: 2, collections: [] };
    const collections: CatalogCollectionStoreConfig[] = [];
    for (const id of ids) {
      if (isStoreId(id) && (await configExists(id))) continue;
      const collection = await readLegacyBundleConfig(id);
      if (collection) {
        collections.push(collection);
        await writeConfigFile(collection);
      }
    }
    const index: CollectionStoreIndexFile = {
      version: 2,
      ...COMPLETE_SCHEMA,
      collections: collections.map((collection) => toIndexEntry(collection)),
    };
    await writeIndexFile(call, index.collections);
    return index;
  }

  async function repairIndexEntrySchema(
    call: StoreCall,
    currentIndex: CollectionStoreIndexFile,
  ): Promise<CollectionStoreIndexFile> {
    let complete = true;
    const collections = await Promise.all(
      currentIndex.collections.map(async (entry) => {
        try {
          const file = await readConfigUnqueued(call, entry.id, false);
          if (file)
            return withStoredCreatedAt(toIndexEntry(file.collection), entry);
        } catch {}
        complete = false;
        return {
          ...entry,
          provenanceUnknown: true,
          hasExistingShare:
            typeof entry.hasExistingShare === 'boolean'
              ? entry.hasExistingShare
              : false,
        };
      }),
    );
    try {
      if (complete) await writeIndexFile(call, collections);
    } catch (error) {
      warn(
        `Could not save the repaired collections/index.json: ${messageOf(error)}`,
      );
    }
    return {
      version: 2,
      ...(complete ? COMPLETE_SCHEMA : {}),
      collections,
    };
  }

  async function reconcileIndexWithConfigs(
    call: StoreCall,
    index: CollectionStoreIndexFile,
    mustWrite: boolean,
  ): Promise<CollectionStoreIndexFile> {
    let fileNames: string[] = [];
    try {
      fileNames = await readdir(collectionsDir);
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') throw error;
    }
    const unindexed = new Set(
      fileNames.flatMap((name) => {
        const id = COLLECTION_CONFIG_FILE_RE.exec(name)?.[1];
        return id ? [id] : [];
      }),
    );
    let retry = false;
    const project = async (
      id: string,
    ): Promise<{
      createdAt: string;
      row: CatalogCollectionStoreIndexEntry;
    } | null> => {
      try {
        const file = await readConfigUnqueued(call, id, false);
        if (file?.collection.id !== id) return null;
        if (!isValidRevision(file.collection.revision)) return null;
        const row = toIndexEntry(file.collection);
        return isListableRow(row)
          ? { createdAt: String(file.collection.createdAt), row }
          : null;
      } catch (error) {
        if (isErrno(error)) retry = true;
        return null;
      }
    };
    const projections = new Map(
      await Promise.all(
        [...unindexed].map(async (id) => [id, await project(id)] as const),
      ),
    );
    if (mustWrite || !retry) rebuildIncomplete = retry;
    let changed = mustWrite;
    const collections: CatalogCollectionStoreIndexEntry[] = [];
    for (const entry of index.collections) {
      if (!unindexed.delete(entry.id)) {
        changed = true;
        continue;
      }
      const projected = projections.get(entry.id);
      if (projected && projected.row.revision !== entry.revision) {
        collections.push(withStoredCreatedAt(projected.row, entry));
        changed = true;
      } else {
        collections.push(entry);
      }
    }
    const adopted: Array<{
      createdAt: string;
      row: CatalogCollectionStoreIndexEntry;
    }> = [];
    for (const id of unindexed) {
      const projected = projections.get(id);
      if (projected) adopted.push(projected);
    }
    adopted.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    collections.push(...adopted.map(({ row }) => row));
    if (!changed && adopted.length === 0) {
      indexReconciled = !retry;
      return index;
    }
    const complete = mustWrite || indexSchemaComplete(index);
    try {
      await writeIndexFile(call, collections, complete);
      indexReconciled = !retry;
    } catch (error) {
      if (mustWrite) throw error;
      warn(
        `Could not save the reconciled collections/index.json: ${messageOf(error)}`,
      );
    }
    if (mustWrite && retry)
      throw new Error(
        'Some Collection configs could not be read; the next read finishes rebuilding collections/index.json.',
      );
    return {
      version: 2,
      ...(complete ? COMPLETE_SCHEMA : {}),
      collections,
    };
  }

  async function setIndexAside(status: 'damaged' | 'newer'): Promise<void> {
    await copyFile(
      indexPath,
      `${indexPath}.${status}-${now().getTime()}`,
      constants.COPYFILE_EXCL,
    );
  }

  async function readStoredIndex(
    call: StoreCall,
    currentIndex: CollectionStoreIndexFile,
  ): Promise<CollectionStoreIndexFile> {
    if (!indexSchemaComplete(currentIndex))
      return repairIndexEntrySchema(call, currentIndex);
    const hasLegacyEntries = currentIndex.collections.some(
      (entry) => typeof entry.hasExistingShare !== 'boolean',
    );
    if (!hasLegacyEntries) return currentIndex;
    const collections = await Promise.all(
      currentIndex.collections.map(async (entry) => {
        if (typeof entry.hasExistingShare === 'boolean') return entry;
        const file = await readConfigUnqueued(call, entry.id, false);
        return { ...entry, hasExistingShare: Boolean(file?.collection.remote) };
      }),
    );
    await writeIndexFile(call, collections);
    return { ...currentIndex, collections };
  }

  async function readIndexUnqueued(
    call: StoreCall,
  ): Promise<CollectionStoreIndexFile> {
    const read = await readIndexFile();
    if (read.status === 'damaged' || read.status === 'newer') {
      await setIndexAside(read.status);
      return reconcileIndexWithConfigs(
        call,
        { version: 2, collections: [] },
        true,
      );
    }
    const index =
      read.status === 'ok'
        ? await readStoredIndex(call, read.index)
        : await migrateLegacyBundles(call);
    if (indexReconciled) return index;
    return reconcileIndexWithConfigs(call, index, false);
  }

  async function readConfigUnqueued(
    call: StoreCall,
    id: string,
    recoverLegacy = true,
  ): Promise<CollectionStoreConfigFile | null> {
    assertSafeId(id);
    try {
      const raw = await readFile(configPath(id), 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (
        !isRecord(parsed) ||
        parsed.version !== 2 ||
        !isRecord(parsed.collection)
      )
        throw new Error(`Invalid Collection config for ${id}`);
      const {
        remote: rawRemote,
        createdAt,
        ...stored
      }: Record<string, unknown> = parsed.collection;
      const remote = parseShareRemoteMetadata(rawRemote);
      const collection = CatalogCollectionStoreConfigSchema.safeParse({
        ...stored,
        ...(typeof createdAt === 'string' ? { createdAt } : {}),
        revision:
          stored.revision ?? createHash('sha256').update(raw).digest('hex'),
        mcpServers: Array.isArray(stored.mcpServers) ? stored.mcpServers : [],
        ...(remote ? { remote } : {}),
      });
      if (!collection.success)
        throw new Error(`Invalid Collection config for ${id}`);
      return { version: 2, collection: collection.data };
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') {
        if (!recoverLegacy) return null;
        await readIndexUnqueued(call);
        return readConfigUnqueued(call, id, false);
      }
      throw error;
    }
  }

  function classifyRead(id: string, error: unknown): CollectionStoreConfigRead {
    if (error instanceof CollectionStoreRefusal) throw error;
    if (isErrno(error))
      return {
        status: 'failed',
        errorName: 'Error',
        errno: errnoOf(error),
        message: `Could not read Collection ${id} (${errnoOf(error) ?? 'unknown'}).`,
      };
    if (isConfigParseFailure(error, id))
      return error instanceof SyntaxError
        ? {
            status: 'failed',
            errorName: 'SyntaxError',
            errno: null,
            message: `Collection config ${id} is not valid JSON.`,
          }
        : {
            status: 'failed',
            errorName: error instanceof TypeError ? 'TypeError' : 'Error',
            errno: null,
            message: `Invalid Collection config for ${id}`,
          };
    return {
      status: 'failed',
      errorName: 'Error',
      errno: null,
      message: `Could not read Collection ${id}.`,
    };
  }

  async function bytesStateUnqueued(
    call: StoreCall,
    id: string,
  ): Promise<CatalogCollectionStoreBytesState> {
    assertSafeId(id);
    let raw: Buffer;
    try {
      raw = await readFile(configPath(id));
    } catch (error) {
      return errnoOf(error) === 'ENOENT'
        ? { status: 'missing' }
        : { status: 'unreadable' };
    }
    let revision: unknown;
    try {
      const file = await readConfigUnqueued(call, id, false);
      if (!file) return { status: 'missing' };
      revision = file.collection.revision;
    } catch (error) {
      if (isErrno(error))
        return errnoOf(error) === 'ENOENT'
          ? { status: 'missing' }
          : { status: 'unreadable' };
      if (!isConfigParseFailure(error, id)) return { status: 'unreadable' };
    }
    return CatalogCollectionRevisionSchema.safeParse(revision).success
      ? { status: 'readable' }
      : {
          status: 'corrupt',
          storedBytesHash: createHash('sha256').update(raw).digest('hex'),
        };
  }

  async function storedSharedSource(
    id: string,
  ): Promise<NonNullable<CatalogCollectionStoreConfig['sharedSource']> | null> {
    try {
      const parsed: unknown = JSON.parse(
        await readFile(configPath(id), 'utf8'),
      );
      if (!isRecord(parsed) || !isRecord(parsed.collection)) return null;
      const source = CatalogCollectionStoreConfigSchema.shape.sharedSource
        .unwrap()
        .safeParse(parsed.collection.sharedSource);
      return source.success ? source.data : null;
    } catch {
      return null;
    }
  }

  async function deleteUnqueued(
    call: StoreCall,
    id: string,
  ): Promise<NonNullable<CatalogCollectionStoreConfig['sharedSource']> | null> {
    assertSafeId(id);
    const sharedSource = await storedSharedSource(id);
    const index = await readIndexUnqueued(call);
    assertWanted();
    try {
      await unlink(configPath(id));
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') throw error;
    }
    await writeIndexFile(
      call,
      index.collections.filter((entry) => entry.id !== id),
      indexSchemaComplete(index),
      false,
    );
    return sharedSource;
  }

  return {
    readIndex: (view, signal) =>
      queued(async (call) => {
        const index = await readIndexUnqueued(call);
        if (view === 'all')
          return { index, inventoryChanged: call.inventoryChanged };
        if (rebuildIncomplete)
          throw new CollectionStoreRefusal(
            'index_rebuilding',
            'Some Collection configs could not be read; collections/index.json is still being rebuilt.',
          );
        return {
          index: {
            ...index,
            collections: index.collections.map((entry) => {
              if (entry.createdAt === undefined) return entry;
              const createdAt = normalizeInstalledAt(entry.createdAt);
              if (createdAt === entry.createdAt) return entry;
              const next: CatalogCollectionStoreIndexEntry = { ...entry };
              delete next.createdAt;
              return createdAt ? { ...next, createdAt } : next;
            }),
          },
          inventoryChanged: call.inventoryChanged,
        };
      }, signal),

    readConfig: (id, recoverLegacy, signal) =>
      queued(async (call) => {
        assertSafeId(id);
        let read: CollectionStoreConfigRead;
        try {
          const file = await readConfigUnqueued(call, id, recoverLegacy);
          read = file
            ? { status: 'found', collection: file.collection }
            : { status: 'missing' };
        } catch (error) {
          read = classifyRead(id, error);
        }
        return { read, inventoryChanged: call.inventoryChanged };
      }, signal),

    readBytesState: (id) => queued((call) => bytesStateUnqueued(call, id)),

    write: (prepared, expected, signal, reservation) =>
      queued(async (call) => {
        assertPreparedCollection(prepared);
        await options.assertMutable?.(prepared.id, reservation);
        const existing = await readConfigUnqueued(call, prepared.id);
        if (expected.kind === 'absent') {
          if (existing)
            throw new CollectionStoreRefusal(
              'conflict',
              'Collection changed. Reload it before saving.',
            );
        } else {
          if (!existing)
            throw new CollectionStoreRefusal(
              'not_found',
              'Collection not found.',
            );
          if (existing.collection.revision !== expected.revision)
            throw new CollectionStoreRefusal(
              'conflict',
              'Collection changed. Reload it before saving.',
            );
        }
        if (existing?.collection.revision === prepared.revision)
          throw new CollectionStoreRefusal(
            'invalid',
            'A save must carry a new revision.',
          );
        const storedCreatedAt = existing?.collection.createdAt;
        const createdAt = existing
          ? typeof storedCreatedAt === 'string' &&
            parseInstalledAt(storedCreatedAt) !== undefined
            ? storedCreatedAt
            : undefined
          : prepared.updatedAt;
        const collection: CatalogCollectionStoreConfig = { ...prepared };
        delete collection.createdAt;
        if (createdAt !== undefined) collection.createdAt = createdAt;
        const ordered: CatalogCollectionStoreConfig = {
          revision: collection.revision,
          id: collection.id,
          name: collection.name,
          description: collection.description,
          skills: collection.skills,
          plugins: collection.plugins,
          mcpServers: collection.mcpServers,
          ...(collection.createdAt === undefined
            ? {}
            : { createdAt: collection.createdAt }),
          updatedAt: collection.updatedAt,
          ...(collection.remote ? { remote: collection.remote } : {}),
          ...(collection.sharedSource
            ? { sharedSource: collection.sharedSource }
            : {}),
        };
        const index = await readIndexUnqueued(call);
        const nextEntries = index.collections.map((entry) =>
          entry.id === ordered.id ? toIndexEntry(ordered, true) : entry,
        );
        if (!nextEntries.some((entry) => entry.id === ordered.id))
          nextEntries.push(toIndexEntry(ordered, true));
        assertWanted();
        let writeStarted = false;
        try {
          await writeConfigFile(ordered, () => {
            writeStarted = true;
          });
          await writeIndexFile(
            call,
            nextEntries,
            indexSchemaComplete(index) || index.collections.length === 0,
          );
        } catch (error) {
          if (writeStarted) {
            if (existing) {
              await writeDurably(
                configPath(ordered.id),
                JSON.stringify(existing, null, 2),
                false,
              );
            } else {
              try {
                await unlink(configPath(ordered.id));
              } catch (cleanupError) {
                if (errnoOf(cleanupError) !== 'ENOENT') throw cleanupError;
              }
            }
            await restoreIndexFile(call, index);
          }
          throw error;
        }
        return { collection: ordered, inventoryChanged: call.inventoryChanged };
      }, signal),

    setRemote: (id, remote, signal) =>
      queued(async (call) => {
        const file = await readConfigUnqueued(call, id);
        if (!file)
          return { found: false, inventoryChanged: call.inventoryChanged };
        await options.assertMutable?.(id);
        const collection: CatalogCollectionStoreConfig = {
          ...file.collection,
          remote: { ...remote },
          revision: randomUUID(),
        };
        const index = await readIndexUnqueued(call);
        let writeStarted = false;
        try {
          await writeConfigFile(collection, () => {
            writeStarted = true;
          });
          await writeIndexFile(
            call,
            index.collections.map((entry) =>
              entry.id === id ? toIndexEntry(collection, true) : entry,
            ),
            indexSchemaComplete(index),
          );
        } catch (error) {
          if (writeStarted) {
            await writeDurably(
              configPath(id),
              JSON.stringify(file, null, 2),
              false,
            );
            await restoreIndexFile(call, index);
          }
          throw error;
        }
        return { found: true, inventoryChanged: call.inventoryChanged };
      }, signal),

    clearRemoteByRemoteId: (remoteId, signal) =>
      queued(async (call) => {
        const index = await readIndexUnqueued(call);
        const nextEntries = [...index.collections];
        const changedCollections: CatalogCollectionStoreConfig[] = [];
        let count = 0;
        try {
          for (let at = 0; at < index.collections.length; at += 1) {
            const entry = index.collections[at];
            if (!entry) continue;
            const file = await readConfigUnqueued(call, entry.id).catch(
              () => null,
            );
            if (file?.collection.remote?.remoteId !== remoteId) continue;
            await options.assertMutable?.(entry.id);
            const collection = { ...file.collection };
            delete collection.remote;
            collection.revision = randomUUID();
            await writeConfigFile(collection, () => {
              changedCollections.push(file.collection);
            });
            nextEntries[at] = toIndexEntry(collection, true);
            count += 1;
          }
          if (count > 0)
            await writeIndexFile(call, nextEntries, indexSchemaComplete(index));
        } catch (error) {
          for (const collection of changedCollections)
            await writeDurably(
              configPath(collection.id),
              JSON.stringify({ version: 2, collection }, null, 2),
              false,
            );
          if (changedCollections.length > 0)
            await restoreIndexFile(call, index);
          throw error;
        }
        return { count, inventoryChanged: call.inventoryChanged };
      }, signal),

    delete: (id, expected, signal, reservation) =>
      queued(async (call) => {
        assertSafeId(id);
        await options.assertMutable?.(id, reservation);
        if (expected.kind === 'revision') {
          const existing = await readConfigUnqueued(call, id);
          if (!existing)
            throw new CollectionStoreRefusal(
              'not_found',
              'Collection not found.',
            );
          if (existing.collection.revision !== expected.revision)
            throw new CollectionStoreRefusal(
              'conflict',
              'Collection changed. Reload it before deleting.',
            );
        }
        const sharedSource = await deleteUnqueued(call, id);
        return { sharedSource, inventoryChanged: call.inventoryChanged };
      }, signal),

    deleteCorrupt: (id, storedBytesHash, signal) =>
      queued(async (call) => {
        await readIndexUnqueued(call);
        const state = await bytesStateUnqueued(call, id);
        if (state.status !== 'corrupt')
          return {
            outcome: state.status,
            sharedSource: null,
            inventoryChanged: call.inventoryChanged,
          };
        if (state.storedBytesHash !== storedBytesHash)
          return {
            outcome: 'changed',
            sharedSource: null,
            inventoryChanged: call.inventoryChanged,
          };
        await options.assertMutable?.(id);
        const sharedSource = await deleteUnqueued(call, id);
        return {
          outcome: 'deleted',
          sharedSource,
          inventoryChanged: call.inventoryChanged,
        };
      }, signal),

    rollback: (id, acceptedRevisions, signal) =>
      queued(async (call) => {
        assertSafeId(id);
        const file = await readConfigUnqueued(call, id);
        await options.assertMutable?.(id);
        if (file && !acceptedRevisions.includes(file.collection.revision ?? ''))
          throw new CollectionStoreRefusal(
            'rollback_changed',
            'Collection changed during installation; cleanup was not applied.',
          );
        const index = await readIndexUnqueued(call);
        assertWanted();
        try {
          await unlink(configPath(id));
        } catch (error) {
          if (errnoOf(error) !== 'ENOENT') throw error;
        }
        await writeIndexFile(
          call,
          index.collections.filter((entry) => entry.id !== id),
          indexSchemaComplete(index),
          false,
        );
        return {
          removed: file !== null,
          inventoryChanged: call.inventoryChanged,
        };
      }, signal),
  };
}
