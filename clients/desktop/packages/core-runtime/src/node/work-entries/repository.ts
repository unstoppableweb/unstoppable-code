import {
  workEntryProjectDeletedError,
  workEntryRegistryRevision,
  WorkEntryRegistryRevisionConflictError,
  WorkEntryReorderMismatchError,
  WorkEntryRowIncarnationConflictError,
  type WorkEntryRegistryFile,
  type WorkEntryRegistryRow,
} from './registry';

export interface WorkEntryRegistryWriteOptions {
  groupMutation?: boolean;
  requireAuthoritativeRead?: boolean;
  sidebarItemGroupId?: string;
  newItemId?: string;
  assertCanCommit?: () => void;
  afterWrite?: () => Promise<void>;
  onInstalled?: (rows: readonly WorkEntryRegistryRow[]) => void;
}

export interface WorkEntryRegistryReconciliation<Row> {
  rows: Row[];
  beforeWrite?: () => Promise<void>;
  afterWrite?: () => Promise<void>;
  rollback?: () => Promise<void>;
}

export type WorkEntryRegistryReconciler<Row> = (
  workspaceId: string,
  entries: Row[],
  options?: WorkEntryRegistryWriteOptions,
) => Promise<WorkEntryRegistryReconciliation<Row>>;

export interface WorkEntryRegistryIo {
  readText(path: string): Promise<string | null>;
  exists(path: string): Promise<boolean>;
  mkdirParent(path: string): Promise<void>;
  tempPath(path: string): string;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  rename(
    source: string,
    target: string,
    options: { beforeRetry: () => void },
  ): Promise<void>;
  unlink(path: string): Promise<void>;
}

export interface WorkEntryRegistryCodec<Row extends WorkEntryRegistryRow> {
  parse(text: string): WorkEntryRegistryFile<Row>;
  serialize(file: WorkEntryRegistryFile<Row>): string;
}

type PrepareRegistryWrite = (
  createParent?: () => Promise<void>,
) => Promise<void>;

export interface WorkEntryRepositoryPorts<Row extends WorkEntryRegistryRow> {
  registryPath(workspaceId: string): string;
  io: WorkEntryRegistryIo;
  codec: WorkEntryRegistryCodec<Row>;
  reconciler?(): WorkEntryRegistryReconciler<Row> | undefined;
  publishGroups?(workspaceId: string): void;
  onListChanged?(workspaceId: string): void;
  assertWriter(): void;
  lock?<T>(
    workspaceId: string,
    work: (prepareWrite: PrepareRegistryWrite) => Promise<T>,
  ): Promise<T>;
}

export interface WorkEntryRegistryTransaction<
  Row extends WorkEntryRegistryRow,
> {
  read(): Promise<WorkEntryRegistryFile<Row>>;
  write(
    file: WorkEntryRegistryFile<Row>,
    options?: WorkEntryRegistryWriteOptions,
  ): Promise<void>;
  assertAdmitted(): void;
  removeRegistry(): Promise<void>;
  invalidateOnSettle(): void;
}

export interface WorkEntryRegistryRead<Row extends WorkEntryRegistryRow> {
  file: WorkEntryRegistryFile<Row>;
  revision: string;
}

export interface WorkEntryRevisionGuard {
  expectedRevision?: string;
}

export type WorkEntryReorderOutcome =
  | { written: true; revision: string }
  | { written: false; revision: null };

export interface WorkEntryRepository<Row extends WorkEntryRegistryRow> {
  readStrict(workspaceId: string): Promise<WorkEntryRegistryFile<Row>>;
  readIfPresent(
    workspaceId: string,
  ): Promise<WorkEntryRegistryFile<Row> | null>;
  exists(workspaceId: string): Promise<boolean>;
  rowState(
    workspaceId: string,
    entryId: string,
  ): Promise<'present' | 'absent' | 'missing-registry'>;
  readWithRevision(workspaceId: string): Promise<WorkEntryRegistryRead<Row>>;
  transact<T>(
    workspaceId: string,
    fn: (tx: WorkEntryRegistryTransaction<Row>) => Promise<T>,
    options?: WorkEntryRevisionGuard,
  ): Promise<T>;
  reorder(
    workspaceId: string,
    entryIds: readonly string[],
    options?: WorkEntryRevisionGuard & { ifPresent?: boolean },
  ): Promise<boolean>;
  reorderWithRevision(
    workspaceId: string,
    entryIds: readonly string[],
    options?: WorkEntryRevisionGuard & {
      ifPresent?: boolean;
      onInstalled?: () => void;
    },
  ): Promise<WorkEntryReorderOutcome>;
  appendRows(workspaceId: string, rows: readonly Row[]): Promise<boolean>;
  removeRow(
    workspaceId: string,
    entryId: string,
    options?: { expectedCreatedAt?: string },
  ): Promise<void>;
  removeIfUnstarted(
    workspaceId: string,
    entryId: string,
    createdAt: string,
    options: { isEmpty: () => Promise<boolean>; onRemoved?: () => void },
  ): Promise<boolean>;
  installRaw(
    workspaceId: string,
    bytes: Uint8Array,
    options?: { beforeInstall?: () => Promise<void> },
  ): Promise<void>;
  retire(workspaceId: string): Promise<unknown> | undefined;
  activate(workspaceId: string): void;
  isRetired(workspaceId: string): boolean;
}

export function createWorkEntryRepository<Row extends WorkEntryRegistryRow>(
  ports: WorkEntryRepositoryPorts<Row>,
): WorkEntryRepository<Row> {
  const { io, codec } = ports;
  const queues = new Map<string, Promise<unknown>>();
  const retired = new Set<string>();
  const failedWriteInvalidations = new Set<string>();

  const assertAdmitted = (workspaceId: string): void => {
    if (retired.has(workspaceId))
      throw workEntryProjectDeletedError(workspaceId);
  };

  async function readIfPresent(
    workspaceId: string,
  ): Promise<WorkEntryRegistryFile<Row> | null> {
    const text = await io.readText(ports.registryPath(workspaceId));
    return text === null ? null : codec.parse(text);
  }

  async function readStrict(
    workspaceId: string,
  ): Promise<WorkEntryRegistryFile<Row>> {
    return (await readIfPresent(workspaceId)) ?? { version: 1, entries: [] };
  }

  async function readWithRevision(
    workspaceId: string,
  ): Promise<WorkEntryRegistryRead<Row>> {
    const file = await readStrict(workspaceId);
    return { file, revision: workEntryRegistryRevision(file.entries) };
  }

  async function install(
    workspaceId: string,
    serialize: () => string | Uint8Array,
    reconciliation: WorkEntryRegistryReconciliation<Row> | undefined,
    assertCanCommit: (() => void) | undefined,
    prepareWrite: PrepareRegistryWrite,
    onInstalled?: () => void,
  ): Promise<void> {
    const path = ports.registryPath(workspaceId);
    const tempPath = io.tempPath(path);
    let installed = false;
    let prepared = false;
    try {
      await reconciliation?.beforeWrite?.();
      prepared = true;
      assertAdmitted(workspaceId);
      await prepareWrite(() => io.mkdirParent(path));
      assertAdmitted(workspaceId);
      await io.writeFile(tempPath, serialize());
      const assertCanInstall = (): void => {
        assertAdmitted(workspaceId);
        assertCanCommit?.();
      };
      assertCanInstall();
      await io.rename(tempPath, path, { beforeRetry: assertCanInstall });
      installed = true;
      onInstalled?.();
      assertAdmitted(workspaceId);
    } catch (error) {
      if (prepared && reconciliation?.rollback) {
        try {
          await reconciliation.rollback();
        } catch (rollbackError) {
          throw Object.assign(
            new Error('Registry write and group rollback failed'),
            { errors: [error, rollbackError] },
          );
        }
      }
      throw error;
    } finally {
      if (!installed) await io.unlink(tempPath).catch(() => undefined);
    }
  }

  async function write(
    workspaceId: string,
    data: WorkEntryRegistryFile<Row>,
    options: WorkEntryRegistryWriteOptions | undefined,
    prepareWrite: PrepareRegistryWrite,
  ): Promise<void> {
    assertAdmitted(workspaceId);
    ports.assertWriter();
    const reconciler = ports.reconciler?.();
    if (options?.sidebarItemGroupId && !reconciler)
      throw new Error('Sidebar item group service is not initialized');
    const reconciliation = reconciler
      ? await reconciler(workspaceId, data.entries, options)
      : undefined;
    const file = reconciliation
      ? { ...data, entries: reconciliation.rows }
      : data;
    const onInstalled = options?.onInstalled;
    await install(
      workspaceId,
      () => codec.serialize(file),
      reconciliation,
      options?.assertCanCommit,
      prepareWrite,
      onInstalled && ((): void => onInstalled(file.entries)),
    );
    try {
      await reconciliation?.afterWrite?.();
      assertAdmitted(workspaceId);
      ports.publishGroups?.(workspaceId);
    } catch (error) {
      failedWriteInvalidations.add(workspaceId);
      throw error;
    }
  }

  function notifyListChanged(workspaceId: string): void {
    try {
      ports.onListChanged?.(workspaceId);
    } catch {}
  }

  function transactInSlot<T>(
    workspaceId: string,
    fn: (
      tx: WorkEntryRegistryTransaction<Row>,
      prepareWrite: PrepareRegistryWrite,
    ) => Promise<T>,
    options?: WorkEntryRevisionGuard,
  ): Promise<T> {
    if (retired.has(workspaceId))
      return Promise.reject(workEntryProjectDeletedError(workspaceId));
    const run = async (prepareWrite: PrepareRegistryWrite): Promise<T> => {
      let primed: WorkEntryRegistryFile<Row> | undefined;
      const expected = options?.expectedRevision;
      if (expected !== undefined) {
        assertAdmitted(workspaceId);
        const current = await readWithRevision(workspaceId);
        if (current.revision !== expected)
          throw new WorkEntryRegistryRevisionConflictError(
            expected,
            current.revision,
          );
        primed = current.file;
      }
      return fn(
        {
          read: async () => {
            const file = primed ?? (await readStrict(workspaceId));
            primed = undefined;
            return file;
          },
          write: (file, writeOptions) =>
            write(workspaceId, file, writeOptions, prepareWrite),
          assertAdmitted: () => assertAdmitted(workspaceId),
          removeRegistry: async () => {
            assertAdmitted(workspaceId);
            await prepareWrite();
            assertAdmitted(workspaceId);
            ports.assertWriter();
            await io.unlink(ports.registryPath(workspaceId));
          },
          invalidateOnSettle: () => {
            failedWriteInvalidations.add(workspaceId);
          },
        },
        prepareWrite,
      );
    };
    const locked = (): Promise<T> =>
      ports.lock
        ? ports.lock(workspaceId, run)
        : run(async (createParent) => {
            await createParent?.();
          });
    const previous = queues.get(workspaceId) ?? Promise.resolve();
    const next = previous.then(locked, locked).finally(() => {
      if (
        failedWriteInvalidations.delete(workspaceId) &&
        !retired.has(workspaceId)
      ) {
        notifyListChanged(workspaceId);
      }
    });
    const settled = next
      .catch(() => undefined)
      .finally(() => {
        if (queues.get(workspaceId) === settled) queues.delete(workspaceId);
      });
    queues.set(workspaceId, settled);
    return next;
  }

  function transact<T>(
    workspaceId: string,
    fn: (tx: WorkEntryRegistryTransaction<Row>) => Promise<T>,
    options?: WorkEntryRevisionGuard,
  ): Promise<T> {
    return transactInSlot(workspaceId, (tx) => fn(tx), options);
  }

  async function reorderInSlot(
    tx: WorkEntryRegistryTransaction<Row>,
    workspaceId: string,
    entryIds: readonly string[],
    options: { ifPresent?: boolean; onInstalled?: () => void } | undefined,
  ): Promise<WorkEntryReorderOutcome> {
    if (
      options?.ifPresent &&
      !(await io.exists(ports.registryPath(workspaceId)))
    )
      return { written: false, revision: null };
    const file = await tx.read();
    const entriesById = new Map(file.entries.map((entry) => [entry.id, entry]));
    if (
      entryIds.length !== file.entries.length ||
      new Set(entryIds).size !== entryIds.length ||
      entryIds.some((entryId) => !entriesById.has(entryId))
    ) {
      throw new WorkEntryReorderMismatchError();
    }
    const installed: { revision?: string } = {};
    await tx.write(
      {
        ...file,
        entries: entryIds.flatMap((entryId) => entriesById.get(entryId) ?? []),
      },
      {
        onInstalled: (rows) => {
          installed.revision = workEntryRegistryRevision(rows);
          options?.onInstalled?.();
        },
      },
    );
    if (installed.revision === undefined)
      throw new Error(
        'The work entry registry write finished without installing.',
      );
    return { written: true, revision: installed.revision };
  }

  return {
    readStrict,
    readIfPresent,
    exists: (workspaceId) => io.exists(ports.registryPath(workspaceId)),
    async rowState(workspaceId, entryId) {
      const registry = await readIfPresent(workspaceId);
      if (!registry) return 'missing-registry';
      return registry.entries.some((entry) => entry.id === entryId)
        ? 'present'
        : 'absent';
    },
    readWithRevision,
    transact,
    reorder: (workspaceId, entryIds, options) =>
      transact(
        workspaceId,
        async (tx) =>
          (await reorderInSlot(tx, workspaceId, entryIds, options)).written,
        options,
      ),
    reorderWithRevision: (workspaceId, entryIds, options) =>
      transact(
        workspaceId,
        (tx) => reorderInSlot(tx, workspaceId, entryIds, options),
        options,
      ),
    appendRows: (workspaceId, rows) =>
      transact(workspaceId, async (tx) => {
        const file = await tx.read();
        const known = new Set(file.entries.map((entry) => entry.id));
        const additions = rows.filter((row) => {
          if (known.has(row.id)) return false;
          known.add(row.id);
          return true;
        });
        if (additions.length === 0) return false;
        await tx.write({
          ...file,
          entries: [...file.entries, ...additions],
        });
        return true;
      }),
    removeRow: (workspaceId, entryId, options) =>
      transact(workspaceId, async (tx) => {
        const file = await tx.read();
        const expectedCreatedAt = options?.expectedCreatedAt;
        if (expectedCreatedAt !== undefined) {
          tx.assertAdmitted();
          const other = file.entries.find(
            (entry) =>
              entry.id === entryId && entry.createdAt !== expectedCreatedAt,
          );
          if (other)
            throw new WorkEntryRowIncarnationConflictError(
              entryId,
              expectedCreatedAt,
              other.createdAt,
            );
        }
        await tx.write({
          ...file,
          entries: file.entries.filter((entry) => entry.id !== entryId),
        });
      }),
    removeIfUnstarted: (workspaceId, entryId, createdAt, options) =>
      transact(workspaceId, async (tx) => {
        const file = await tx.read();
        const row = file.entries.find((entry) => entry.id === entryId);
        if (!row || row.createdAt !== createdAt) return false;
        if (!(await options.isEmpty())) return false;
        await tx.write({
          ...file,
          entries: file.entries.filter((entry) => entry !== row),
        });
        options.onRemoved?.();
        return true;
      }),
    installRaw: (workspaceId, bytes, options) =>
      transactInSlot(workspaceId, async (_tx, prepareWrite) => {
        codec.parse(
          new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes),
        );
        assertAdmitted(workspaceId);
        ports.assertWriter();
        await options?.beforeInstall?.();
        await install(
          workspaceId,
          () => bytes,
          undefined,
          undefined,
          prepareWrite,
        );
      }),
    retire(workspaceId) {
      retired.add(workspaceId);
      return queues.get(workspaceId);
    },
    activate: (workspaceId) => {
      retired.delete(workspaceId);
    },
    isRetired: (workspaceId) => retired.has(workspaceId),
  };
}
