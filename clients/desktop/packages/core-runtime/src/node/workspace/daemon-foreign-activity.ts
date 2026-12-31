import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS,
  CORE_WORKSPACE_FOREIGN_ACTIVITY_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_FOREIGN_ACTIVITY_QUERY_DEFINITIONS,
  CORE_WORKSPACE_FOREIGN_ACTIVITY_STREAM_DEFINITIONS,
  CoreWorkspaceForeignActivityLedgerFileSchema,
  type CanopyCallerDescriptor,
  type CoreWorkspaceForeignActivityOperation,
  type CoreWorkspaceForeignActivityProjection,
  type CoreWorkspaceForeignActivitySourceOperation,
  type CoreWorkspaceForeignActivitySourceSnapshot,
  type CoreWorkspaceForeignActivitySourceUpdate,
  type CoreWorkspaceForeignActivitySyncAction,
  type CoreWorkspaceForeignActivitySyncResult,
  type CoreWorkspaceForeignActivityTarget,
} from '@canopy/protocol/canopy-core';
import {
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  renameReplacing,
  type RenameReplacingOptions,
} from '../rename-replacing';
import { worktreeIdForSavedReference } from '../w5/worktree-storage-keys';
import {
  ForeignActivityLedger,
  type ForeignActivityLedgerFile,
  type ForeignActivityOperation,
  type ForeignActivitySourceEvent,
} from './foreign-activity-ledger';

/*
 * CAN-9912 L6: core-daemon's foreign activity carryover store and module
 * (`core.workspace.foreignActivity.{get,sync,events}`).
 *
 * Sole reader and writer of `<dataRoot>/foreign-activity-ledger.json` on
 * macOS, Linux and Windows.
 */

export const FOREIGN_ACTIVITY_LEDGER_FILENAME = 'foreign-activity-ledger.json';
const MAX_LEDGER_FILE_BYTES = 4 * 1024 * 1024;
const LINGER_MS = 30_000;

export const CORE_WORKSPACE_FOREIGN_ACTIVITY_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS.host];

export const CORE_WORKSPACE_FOREIGN_ACTIVITY_OPERATIONS: readonly string[] = [
  'core.workspace.foreignActivity.get',
  'core.workspace.foreignActivity.sync',
  'core.workspace.foreignActivity.events',
];

export type DaemonForeignActivityWorkspaceResolution =
  | {
      readonly status: 'ok';
      readonly context: WorkspaceContext;
      readonly name: string;
    }
  | { readonly status: 'invalid' | 'unreadable' };

export interface DaemonForeignActivityStoreOptions {
  /** Canonical data root holding `foreign-activity-ledger.json`. */
  readonly dataRoot: string;
  /** Injected host OS for Windows rename retries (`renameReplacing`). */
  readonly os?: string | null;
  /** Resolves workspace ownership and display name from canonical daemon data. */
  readonly resolveWorkspace: (
    workspaceId: string,
  ) => Promise<DaemonForeignActivityWorkspaceResolution>;
  readonly now?: () => number;
  readonly createId?: () => string;
  readonly rename?: RenameReplacingOptions['rename'];
  readonly sleep?: RenameReplacingOptions['sleep'];
}

export interface DaemonForeignActivityStore {
  get(): Promise<CoreWorkspaceForeignActivityProjection>;
  sync(
    action: CoreWorkspaceForeignActivitySyncAction,
  ): Promise<CoreWorkspaceForeignActivitySyncResult>;
  subscribe(
    listener: (projection: CoreWorkspaceForeignActivityProjection) => void,
  ): () => void;
  whenIdle(): Promise<void>;
  dispose(): void;
}

function sourceKey(
  operation: CoreWorkspaceForeignActivitySourceOperation,
): string {
  return JSON.stringify([
    operation.source,
    operation.workspaceId,
    operation.worktreeId,
    operation.chatId ?? operation.operationId,
  ]);
}

function targetOf(
  operation: ForeignActivityOperation,
): CoreWorkspaceForeignActivityTarget {
  return {
    source: operation.source,
    operationId: operation.operationId,
    workspaceId: operation.workspaceId,
    worktreeId: operation.worktreeId,
    ...(operation.chatId !== undefined ? { chatId: operation.chatId } : {}),
    resultToken: operation.resultToken,
  };
}

function toWireOperation(
  operation: ForeignActivityOperation,
): CoreWorkspaceForeignActivityOperation {
  return {
    source: operation.source,
    operationId: operation.operationId,
    workspaceId: operation.workspaceId,
    worktreeId: operation.worktreeId,
    ...(operation.chatId !== undefined ? { chatId: operation.chatId } : {}),
    context: operation.context,
    active: operation.active,
    resultToken: operation.resultToken,
    unreadToken: operation.unreadToken,
  };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? typeof error.code === 'string'
      ? error.code
      : undefined
    : undefined;
}

async function readRegularJsonFile(filePath: string): Promise<unknown> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    if (info.size > MAX_LEDGER_FILE_BYTES) return null;
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    handle = await open(filePath, fsConstants.O_RDONLY | noFollow);
    const statInfo = await handle.stat();
    if (!statInfo.isFile() || statInfo.size > MAX_LEDGER_FILE_BYTES) {
      return null;
    }
    const content = await handle.readFile({ encoding: 'utf8' });
    if (Buffer.byteLength(content, 'utf8') > MAX_LEDGER_FILE_BYTES) {
      return null;
    }
    return JSON.parse(content) as unknown;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writeLedgerFileAtomically(
  filePath: string,
  payload: string,
  renameOptions: RenameReplacingOptions,
): Promise<void> {
  if (Buffer.byteLength(payload, 'utf8') > MAX_LEDGER_FILE_BYTES) return;
  try {
    const existing = await lstat(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      return;
    }
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') return;
  }
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(
    dir,
    `.foreign-activity-ledger.json.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0);
    handle = await open(tempPath, flags, 0o600);
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await renameReplacing(tempPath, filePath, renameOptions);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function unlinkRegularLedgerFile(filePath: string): Promise<void> {
  try {
    const info = await lstat(filePath);
    if (info.isDirectory()) return;
    await unlink(filePath);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      // Best-effort cleanup; attention stays usable even if deletion fails.
    }
  }
}

export function createDaemonForeignActivityStore(
  options: DaemonForeignActivityStoreOptions,
): DaemonForeignActivityStore {
  const {
    dataRoot,
    os = null,
    resolveWorkspace: resolveWorkspacePort,
    now = Date.now,
    createId = randomUUID,
    rename: renameFn,
    sleep,
  } = options;
  const renameOptions: RenameReplacingOptions = {
    platform: os,
    ...(renameFn ? { rename: renameFn } : {}),
    ...(sleep ? { sleep } : {}),
  };
  const filePath = join(dataRoot, FOREIGN_ACTIVITY_LEDGER_FILENAME);

  const operations = new Map<string, ForeignActivityOperation>();
  const names = new Map<string, string>();
  const sourceListeners = new Set<
    (event: ForeignActivitySourceEvent) => void
  >();
  const listeners = new Set<
    (projection: CoreWorkspaceForeignActivityProjection) => void
  >();

  let sourceSequence = 0;
  let ledgerSequence = 0;
  let projectionSequence = 0;
  let generation = 0;
  let accountId = '';
  let enabled = false;
  let currentContext: WorkspaceContext = { kind: 'personal' };
  let organizationIds = new Set<string>();
  let disposed = false;
  let chain: Promise<unknown> = Promise.resolve();
  let writes: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const ledger = new ForeignActivityLedger(
    {
      subscribe: (listener): (() => void) => {
        sourceListeners.add(listener);
        return (): void => {
          sourceListeners.delete(listener);
        };
      },
      snapshot: (): {
        sequence: number;
        operations: ForeignActivityOperation[];
      } => ({
        sequence: ledgerSequence,
        operations: Array.from(operations.values()),
      }),
    },
    now,
    createId,
  );

  function canRetainContext(context: WorkspaceContext): boolean {
    return (
      context.kind === 'personal' || organizationIds.has(context.organizationId)
    );
  }

  function buildProjection(): CoreWorkspaceForeignActivityProjection {
    const groups = new Map<
      string,
      CoreWorkspaceForeignActivityProjection['groups'][number]
    >();
    if (enabled) {
      const entries = ledger
        .entries()
        .sort(
          (left, right): number =>
            Number(right.state === 'FOREIGN_COMPLETED_UNREAD') -
              Number(left.state === 'FOREIGN_COMPLETED_UNREAD') ||
            Number(right.state === 'FOREIGN_ACTIVE') -
              Number(left.state === 'FOREIGN_ACTIVE') ||
            right.changedAt - left.changedAt,
        );
      for (const entry of entries) {
        const operation = entry.operation;
        if (
          operation.context.kind === 'organization' &&
          !organizationIds.has(operation.context.organizationId)
        ) {
          continue;
        }
        const contextKey = serializeWorkspaceContext(operation.context);
        let group = groups.get(contextKey);
        if (group === undefined) {
          group = { context: operation.context, workspaces: [] };
          groups.set(contextKey, group);
        }
        let row = group.workspaces.find(
          (workspace): boolean =>
            workspace.workspaceId === operation.workspaceId,
        );
        if (row === undefined) {
          row = {
            workspaceId: operation.workspaceId,
            name: names.get(operation.workspaceId) ?? 'Project',
            running: 0,
            unread: 0,
            interrupted: false,
            latestTarget: targetOf(operation),
            stopTargets: [],
          };
          group.workspaces.push(row);
        }
        if (entry.state === 'FOREIGN_ACTIVE') {
          row.running += 1;
          row.stopTargets.push(targetOf(operation));
        }
        if (entry.state === 'FOREIGN_COMPLETED_UNREAD') row.unread += 1;
        if (entry.interrupted) row.interrupted = true;
      }
    }
    return {
      epoch: ledger.file().epoch,
      sequence: projectionSequence,
      groups: Array.from(groups.values()),
    };
  }

  function scheduleWrite(
    file: ForeignActivityLedgerFile,
    writeGen: number,
  ): void {
    writes = writes
      .then(async (): Promise<void> => {
        if (disposed || writeGen !== generation || file.accountId === '') {
          return;
        }
        await writeLedgerFileAtomically(
          filePath,
          `${JSON.stringify(file)}\n`,
          renameOptions,
        );
      })
      .catch((): void => {
        /* Attention remains usable if local persistence fails. */
      });
  }

  function publish(persist = true): void {
    if (disposed) return;
    projectionSequence += 1;
    const projection = buildProjection();
    for (const listener of Array.from(listeners)) {
      try {
        listener(projection);
      } catch {
        // A faulty subscriber must not break projection delivery for others.
      }
    }
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const lingering = ledger
      .entries()
      .filter((entry): boolean => entry.state === 'FOREIGN_COMPLETED_LINGER');
    if (lingering.length > 0) {
      const deadline = Math.min(
        ...lingering.map((entry): number => entry.changedAt + LINGER_MS),
      );
      timer = setTimeout((): void => publish(), Math.max(1, deadline - now()));
      timer.unref?.();
    }
    if (!persist || !enabled) return;
    const file = ledger.file();
    scheduleWrite(file, generation);
  }

  const unsubscribeLedger = ledger.subscribe((): void => publish());

  function deliver(event: ForeignActivitySourceEvent): void {
    const delivered = { ...event, sequence: ++ledgerSequence };
    for (const listener of Array.from(sourceListeners)) listener(delivered);
  }

  async function resolveWorkspace(
    workspaceId: string,
    expectedGeneration: number,
  ): Promise<
    | { readonly status: 'ok'; readonly context: WorkspaceContext }
    | {
        readonly status: 'invalid' | 'unreadable' | 'stale';
        readonly context: null;
      }
  > {
    const resolved = await resolveWorkspacePort(workspaceId).catch(
      (): DaemonForeignActivityWorkspaceResolution => ({
        status: 'unreadable',
      }),
    );
    if (disposed || expectedGeneration !== generation) {
      return { status: 'stale', context: null };
    }
    if (resolved.status !== 'ok') {
      return { status: resolved.status, context: null };
    }
    names.set(workspaceId, resolved.name || 'Project');
    return { status: 'ok', context: resolved.context };
  }

  async function loadSnapshot(
    snapshot: CoreWorkspaceForeignActivitySourceSnapshot,
    expectedGeneration: number,
  ): Promise<void> {
    operations.clear();
    for (const source of snapshot.operations) {
      const resolved = await resolveWorkspace(
        source.workspaceId,
        expectedGeneration,
      );
      if (resolved.status === 'stale') return;
      if (resolved.status === 'ok' && canRetainContext(resolved.context)) {
        operations.set(sourceKey(source), {
          ...source,
          context: resolved.context,
        });
      }
    }
    sourceSequence = snapshot.sequence;
  }

  async function openAccountEpoch(expectedGeneration: number): Promise<void> {
    if (disposed || expectedGeneration !== generation) return;
    await writes;
    if (disposed || expectedGeneration !== generation) return;
    await unlinkRegularLedgerFile(filePath);
    if (disposed || expectedGeneration !== generation) return;
    if (accountId && enabled) {
      ledger.switchContext(accountId, currentContext);
    }
  }

  async function restoreAccountEpoch(
    expectedGeneration: number,
    snapshot: CoreWorkspaceForeignActivitySourceSnapshot,
  ): Promise<CoreWorkspaceForeignActivityOperation[]> {
    if (disposed || expectedGeneration !== generation || !enabled) return [];
    await loadSnapshot(snapshot, expectedGeneration);
    if (disposed || expectedGeneration !== generation) return [];
    const raw = await readRegularJsonFile(filePath);
    if (disposed || expectedGeneration !== generation) return [];
    const parsed = CoreWorkspaceForeignActivityLedgerFileSchema.safeParse(raw);
    if (!parsed.success || parsed.data.accountId !== accountId) {
      await openAccountEpoch(expectedGeneration);
      return [];
    }
    const retained = parsed.data.entries
      .filter((entry): boolean => canRetainContext(entry.operation.context))
      .map((entry) => ({
        ...entry,
        operation: {
          ...entry.operation,
          worktreeId: worktreeIdForSavedReference(
            entry.operation.workspaceId,
            entry.operation.worktreeId,
          ),
        },
      }));
    ledger.restore({ ...parsed.data, entries: retained }, currentContext);
    return retained.map((entry) => toWireOperation(entry.operation));
  }

  async function acceptSourceUpdate(
    event: CoreWorkspaceForeignActivitySourceUpdate,
    expectedGeneration: number,
  ): Promise<void> {
    if (event.sequence <= sourceSequence) return;
    const resolved = await resolveWorkspace(
      event.operation.workspaceId,
      expectedGeneration,
    );
    if (resolved.status === 'stale') return;
    if (resolved.status !== 'ok' || !canRetainContext(resolved.context)) {
      names.delete(event.operation.workspaceId);
      for (const [operationKey, operation] of Array.from(operations)) {
        if (operation.workspaceId !== event.operation.workspaceId) continue;
        operations.delete(operationKey);
        deliver({ ...event, operation, removed: true });
      }
      for (const { operation } of ledger.entries()) {
        if (operation.workspaceId === event.operation.workspaceId) {
          deliver({ ...event, operation, removed: true });
        }
      }
      sourceSequence = event.sequence;
      return;
    }
    sourceSequence = event.sequence;
    const operation: ForeignActivityOperation = {
      ...event.operation,
      context: resolved.context,
    };
    if (event.removed) operations.delete(sourceKey(operation));
    else operations.set(sourceKey(operation), operation);
    deliver({ ...event, operation });
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (disposed) {
      return Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.workspace.foreignActivity.unavailable',
          message: 'Foreign activity store has been disposed.',
          retry: { kind: 'never' },
        }),
      );
    }
    const run = chain.then(task, task);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function runSync(
    action: CoreWorkspaceForeignActivitySyncAction,
  ): Promise<CoreWorkspaceForeignActivitySyncResult> {
    switch (action.kind) {
      case 'initialize': {
        enabled = action.organizationProjectsAvailable;
        currentContext = action.context;
        organizationIds = new Set(action.organizationIds);
        accountId = action.accountStatus === 'ok' ? action.accountId : '';
        generation += 1;
        const currentGen = generation;
        sourceSequence = 0;
        operations.clear();
        names.clear();
        ledger.purge();
        if (!enabled || !accountId) {
          if (!enabled || action.accountStatus === 'ok') {
            await writes;
            if (!disposed && currentGen === generation) {
              await unlinkRegularLedgerFile(filePath);
            }
          }
          return { generation, projection: buildProjection() };
        }
        const savedOperations = await restoreAccountEpoch(
          currentGen,
          action.snapshot,
        );
        return {
          generation,
          projection: buildProjection(),
          ...(savedOperations.length > 0 ? { savedOperations } : {}),
        };
      }
      case 'reconcile': {
        enabled = action.organizationProjectsAvailable;
        organizationIds = new Set(action.organizationIds);
        if (action.generation !== generation || !enabled) {
          return { generation, projection: buildProjection() };
        }
        const currentGen = generation;
        const retainedEntries = ledger.entries();
        for (const entry of retainedEntries) {
          const resolved = await resolveWorkspace(
            entry.operation.workspaceId,
            currentGen,
          );
          if (resolved.status === 'stale') {
            return { generation, projection: buildProjection() };
          }
          if (resolved.status === 'unreadable') continue;
          if (resolved.status !== 'ok' || !canRetainContext(resolved.context)) {
            names.delete(entry.operation.workspaceId);
            deliver({
              sequence: sourceSequence,
              operation: entry.operation,
              removed: true,
            });
          }
        }
        for (const alive of action.aliveOperations) {
          const resolved = await resolveWorkspace(
            alive.workspaceId,
            currentGen,
          );
          if (resolved.status === 'stale') {
            return { generation, projection: buildProjection() };
          }
          if (resolved.status === 'ok' && canRetainContext(resolved.context)) {
            operations.set(sourceKey(alive), {
              ...alive,
              context: resolved.context,
            });
          }
        }
        for (const settled of action.settledOperations) {
          const resolved = await resolveWorkspace(
            settled.workspaceId,
            currentGen,
          );
          if (resolved.status === 'stale') {
            return { generation, projection: buildProjection() };
          }
          if (resolved.status !== 'ok' || !canRetainContext(resolved.context)) {
            continue;
          }
          const completed: ForeignActivityOperation = {
            ...settled,
            context: resolved.context,
          };
          const opKey = sourceKey(completed);
          if (operations.get(opKey)?.operationId === completed.operationId) {
            operations.delete(opKey);
          }
          if (!operations.has(opKey)) {
            operations.set(opKey, completed);
          }
          deliver({
            sequence: sourceSequence,
            operation: completed,
          });
        }
        for (const source of action.hydratedSources) {
          ledger.reconcile(source, true);
        }
        return { generation, projection: buildProjection() };
      }
      case 'sourceUpdate': {
        enabled = action.organizationProjectsAvailable;
        organizationIds = new Set(action.organizationIds);
        if (!enabled) {
          return { generation, projection: buildProjection() };
        }
        await acceptSourceUpdate(action.event, generation);
        return { generation, projection: buildProjection() };
      }
      case 'contextChange': {
        enabled = action.organizationProjectsAvailable;
        currentContext = action.context;
        organizationIds = new Set(action.organizationIds);
        if (
          accountId === '' &&
          action.accountStatus === 'ok' &&
          action.accountId !== ''
        ) {
          accountId = action.accountId;
          generation += 1;
          const currentGen = generation;
          const savedOperations = await restoreAccountEpoch(
            currentGen,
            action.snapshot ?? { sequence: sourceSequence, operations: [] },
          );
          return {
            generation,
            projection: buildProjection(),
            ...(savedOperations.length > 0 ? { savedOperations } : {}),
          };
        }
        if (!enabled || accountId === '') {
          return { generation, projection: buildProjection() };
        }
        if (action.reason === 'organizations' || action.reason === 'departed') {
          for (const [operationKey, operation] of Array.from(operations)) {
            if (!canRetainContext(operation.context)) {
              operations.delete(operationKey);
              names.delete(operation.workspaceId);
            }
          }
          ledger.retainContexts((context): boolean =>
            canRetainContext(context),
          );
        }
        if (action.reason !== 'switch' && action.reason !== 'departed') {
          publish();
          return { generation, projection: buildProjection() };
        }
        const currentGen = generation;
        if (action.snapshot !== undefined) {
          await loadSnapshot(action.snapshot, currentGen);
        }
        if (disposed || currentGen !== generation) {
          return { generation, projection: buildProjection() };
        }
        ledger.switchContext(accountId, currentContext);
        return { generation, projection: buildProjection() };
      }
      case 'accountChange': {
        enabled = action.organizationProjectsAvailable;
        currentContext = action.context;
        organizationIds = new Set(action.organizationIds);
        if (action.accountId === accountId) {
          return { generation, projection: buildProjection() };
        }
        accountId = action.accountId;
        generation += 1;
        const currentGen = generation;
        sourceSequence = 0;
        operations.clear();
        names.clear();
        ledger.purge();
        if (action.snapshot !== undefined && accountId && enabled) {
          await loadSnapshot(action.snapshot, currentGen);
        }
        await openAccountEpoch(currentGen);
        return { generation, projection: buildProjection() };
      }
    }
  }

  return {
    get(): Promise<CoreWorkspaceForeignActivityProjection> {
      return enqueue(async () => {
        await writes;
        return buildProjection();
      });
    },
    sync(
      action: CoreWorkspaceForeignActivitySyncAction,
    ): Promise<CoreWorkspaceForeignActivitySyncResult> {
      return enqueue(() => runSync(action));
    },
    subscribe(
      listener: (projection: CoreWorkspaceForeignActivityProjection) => void,
    ): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    async whenIdle(): Promise<void> {
      await chain;
      await writes;
    },
    dispose(): void {
      disposed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      unsubscribeLedger();
      ledger.dispose();
      listeners.clear();
      sourceListeners.clear();
    },
  };
}

/**
 * `core.workspace.foreignActivity.{get,sync,events}` over the daemon's
 * foreign-activity carryover store (CAN-9912 L6).
 */
export function createCoreForeignActivityModule(
  store: DaemonForeignActivityStore,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.workspace.foreignActivity',
    plane: 'core',
    services: [
      {
        name: 'core.workspace.foreignActivity',
        plane: 'core',
        stop: {
          4: (): void => {
            store.dispose();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_WORKSPACE_FOREIGN_ACTIVITY_QUERY_DEFINITIONS,
      instructions: CORE_WORKSPACE_FOREIGN_ACTIVITY_INSTRUCTION_DEFINITIONS,
      streams: CORE_WORKSPACE_FOREIGN_ACTIVITY_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.workspace.foreignActivity.get': () => store.get(),
      },
      instructions: {
        'core.workspace.foreignActivity.sync': ({ action }) =>
          store.sync(action),
      },
      streams: {
        'core.workspace.foreignActivity.events': (_params, _context, sink) => {
          const unsubscribe = store.subscribe((projection) => {
            sink.emit(projection);
          });
          return Promise.resolve(unsubscribe);
        },
      },
    },
  });
}
