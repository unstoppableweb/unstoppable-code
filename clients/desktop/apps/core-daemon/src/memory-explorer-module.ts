import { statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  CanopyOperationError,
  canopyInternalError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  listLocalMemoryFiles,
  readLocalMemoryDocument,
  updateLocalMemoryFile,
  deleteLocalMemoryFile,
  mutateLocalMemoryItem,
  LocalMemoryScopeReadOnlyError,
  LocalMemoryReplicaUnavailableError,
  ExcludedMemoryFileError,
  MemoryFileTooLargeError,
  MemoryRevisionConflictError,
  MemoryDeleteNotAllowedError,
  MemoryTooManyFilesError,
  MemoryEditInvalidError,
  LocalMemoryScopeLockTimeoutError,
  LocalMemoryScopeLockCancelledError,
  LocalMemoryScopeLockLostError,
  type LocalMemoryWriteTarget,
  type MemoryReplicaHooks,
} from '@canopy/memory-store/explorer';
import {
  assertAdmittedWriter,
  STORAGE_OWNERSHIP,
} from '@canopy/core-runtime/storage';
import {
  readUsage,
  recordUsage,
  seedEntry,
  usageEntryFor,
} from '@canopy/memory-store/usage';
import {
  parseMemoryDocument,
  type ParsedMemoryDocument,
} from '@canopy/memory-store/document-parser';
import {
  botMemoryDirUnder,
  runWithMemoryDataDir,
} from '@canopy/memory-store/bot-memory-paths';
import {
  assertBotMemoryScopePathContained,
  LocalMemoryWriteAdmissionError,
  MemoryPathNotContainedError,
  runWithMemoryWriteAdmission,
  runWithMemoryWriteBarrier,
} from '@canopy/memory-store/memory-files';
import { withBotRegistryFileLock } from '@canopy/core-runtime/node/bots/registry-store';
import { createLabsChoicesBotsGate } from '@canopy/core-runtime/node/bots/labs-gate';
import { createDaemonLocalMemoryPolicy } from '@canopy/core-runtime/node/memory';
import { isBotId, projectIdForBotId } from '@canopy/protocol/chat-targets';
import {
  CORE_MEMORY_DOCUMENT_LIST_SCHEMA_REVISION,
  CORE_MEMORY_BOT_USAGE_INSTRUCTIONS,
  CORE_MEMORY_EXPLORER_QUERY_DEFINITIONS,
  CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS,
  MEMORY_GRANTS,
  type ExplorerMemoryTarget,
  type MemoryFileSummary,
} from '@canopy/protocol/canopy-core';

/** What a leased caller needs for the Explorer CRUD this module serves. */
export const CORE_MEMORY_EXPLORER_CALLER_GRANTS = [
  MEMORY_GRANTS.read,
  MEMORY_GRANTS.write,
] as const;

/** All six Explorer CRUD operation names, for lease-binding in the control plane. */
export const CORE_MEMORY_EXPLORER_OPERATIONS = [
  'core.memory.document.list',
  'core.memory.document.read',
  'core.memory.document.write',
  'core.memory.document.delete',
  'core.memory.item.update',
  'core.memory.item.delete',
] as const;

/** The four writes whose lease-fence refusal requests the same key; no dedup or result replay until CAN-4733. */
export const CORE_MEMORY_EXPLORER_WRITE_OPERATIONS = [
  'core.memory.document.write',
  'core.memory.document.delete',
  'core.memory.item.update',
  'core.memory.item.delete',
] as const;

/** A synced account replica a user or project scope resolves to. */
export interface DaemonMemoryReplicaScope {
  readonly dir: string;
  readonly accountId: string;
}

/**
 * The daemon's memory sync replicas (CAN-9910 PR1): where the signed-in
 * account keeps a user or project scope, and the hooks a write into it
 * queues its sync effect with. `resolveScope` answers null for device-local
 * memory, always for a Bot, and throws while the scope's folder is
 * unsettled, so nothing falls through to another folder.
 */
export interface DaemonMemoryReplicas {
  resolveScope(target: ExplorerMemoryTarget): DaemonMemoryReplicaScope | null;
  /** Calls `listener` whenever a scope may resolve elsewhere. */
  onRoutingChanged?(listener: () => void): () => void;
  readonly replicaHooks: MemoryReplicaHooks;
}

/**
 * The scope's files with their advisory usage. Usage is left out while
 * tracking is unknown for the scope or its file can't be read.
 */
export async function withAdvisoryUsage(
  dir: string,
  files: MemoryFileSummary[],
): Promise<MemoryFileSummary[]> {
  const usage = await readUsage(dir).catch(() => null);
  if (!usage || usage.trackingSince === null) return files;
  return files.map((file) => ({
    ...file,
    usageCount: usageEntryFor(usage.entries, file.fileKey)?.usageCount ?? 0,
  }));
}

export interface DaemonMemoryExplorerOptions {
  readonly canWriteDeviceLocal?: (target: ExplorerMemoryTarget) => boolean;
  /** Account replicas served for user and project scopes (CAN-9910 PR1). */
  readonly replicas?: DaemonMemoryReplicas;
  /** The data root Electron main keeps its device-local memory under. */
  readonly dataRoot: string;
  /**
   * Scoped data-root resolver bound per handler invocation via
   * `runWithMemoryDataDir` (`AsyncLocalStorage`) instead of mutating
   * process-global state. Defaults to `() => dataRoot`.
   */
  readonly dataRootResolver?: () => string;
  /**
   * Whether the project is one the daemon's own read-only workspace reads
   * list. Absent, workspace memory is not served here.
   */
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  /**
   * Called when a scope exceeds the max-files limit. Routes the warning
   * through the host's logging infrastructure rather than process.emitWarning.
   * Absent falls back to process.emitWarning (the default Node.js path).
   */
  readonly onTooManyFiles?: (scopeDir: string, fileCount: number) => void;
  /**
   * The live Bots Labs gate for Bot-scope admission. Absent, the daemon reads
   * `labs-experiments/bots-effective.json` under the data root (fail closed).
   */
  readonly isBotsEnabled?: BotsEnabledCheck;
  /** A desktop owner must confirm the same gate at every commit and reply. */
  readonly checkBotGateGeneration?: (generation: string) => Promise<boolean>;
}

function explorerStopped(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service is stopping and no longer serves memory.',
    retry: { kind: 'never' },
  });
}

function workspaceNotFound(workspaceId: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: `Project ${workspaceId} was not found.`,
    code: 'core.memory.workspace.notFound',
    retry: { kind: 'never' },
  });
}

function workspaceMemoryUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This service does not read project memory.',
    retry: { kind: 'never' },
  });
}

function entryNotFound(
  message = 'This memory file was not found.',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message,
    code: 'core.memory.entry.notFound',
    retry: { kind: 'never' },
  });
}

function revisionConflict(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message,
    code: 'core.memory.revisionConflict',
    retry: { kind: 'never' },
  });
}

function scopeReadOnly(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    code: 'core.memory.scopeReadOnly',
    retry: { kind: 'never' },
  });
}

function deleteNotAllowed(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    code: 'core.memory.deleteNotAllowed',
    retry: { kind: 'never' },
  });
}

function tooManyFiles(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    code: 'core.memory.tooManyFiles',
    retry: { kind: 'never' },
  });
}

function wrapExplorerError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  // Bot admission was revoked (or its folder moved) under the scope lock.
  if (error instanceof LocalMemoryWriteAdmissionError) {
    return botMemoryUnavailable();
  }
  if (error instanceof LocalMemoryScopeReadOnlyError) {
    return scopeReadOnly(error.message);
  }
  if (error instanceof LocalMemoryReplicaUnavailableError) {
    return new CanopyOperationError({
      kind: 'capability_unavailable',
      message: error.message,
      retry: { kind: 'never' },
    });
  }
  if (error instanceof MemoryRevisionConflictError) {
    return revisionConflict(error.message);
  }
  if (error instanceof MemoryEditInvalidError) {
    return new CanopyOperationError({
      kind: 'invalid_argument',
      message: error.message,
      retry: { kind: 'never' },
    });
  }
  if (
    error instanceof LocalMemoryScopeLockTimeoutError ||
    error instanceof LocalMemoryScopeLockLostError ||
    error instanceof LocalMemoryScopeLockCancelledError
  ) {
    // Lock errors only arise in write handlers (keyed idempotency). The write
    // did not commit (timeout/cancel = lock never acquired; lost = lock dropped
    // before the rename) — same_idempotency_key is safe and valid for
    // KeyedRetryDirectiveSchema (same_request is not).
    return new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The memory scope lock is held by another writer. Try again.',
      retry: { kind: 'same_idempotency_key' },
    });
  }
  // MemoryPathNotContainedError message contains absolute host paths; use a fixed message.
  if (error instanceof MemoryPathNotContainedError) {
    return entryNotFound();
  }
  if (
    error instanceof ExcludedMemoryFileError ||
    error instanceof MemoryFileTooLargeError
  ) {
    return entryNotFound(error.message);
  }
  if (error instanceof MemoryDeleteNotAllowedError) {
    return deleteNotAllowed(error.message);
  }
  if (error instanceof MemoryTooManyFilesError) {
    return tooManyFiles(error.message);
  }
  // ENOENT/ENOTDIR: file was deleted between path validation and the read/write
  if (error instanceof Error && 'code' in error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return entryNotFound();
    }
  }
  // Never forward error.message for unrecognised errors: Node fs messages
  // contain absolute host paths that must not cross the protocol boundary.
  return canopyInternalError('An unexpected memory error occurred.', error);
}

function parseDoc(
  fileKey: string,
  content: string,
): Promise<ParsedMemoryDocument> {
  // Yield to the event loop so pending heartbeats and other tasks can run
  // before the synchronous markdown parse. Full worker-pool offload is tracked
  // for M1b (CAN-9910).
  return new Promise((resolve, reject) =>
    setImmediate(() => {
      try {
        resolve(parseMemoryDocument(fileKey, content));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    }),
  );
}

/**
 * Memory Explorer CRUD for Electron main's own windows (CAN-9910 M1a):
 * list, read, write, delete documents and mutate items. Reads the same
 * device-local folders under the same data root as Electron main's dispatcher.
 * Bot scope goes through its path-containment check. A user or project
 * scope the signed-in account keeps as a synced replica is served from that
 * replica, with its sync hooks (CAN-9910 PR1); the write rechecks the
 * account under the scope lock.
 */
export function createDaemonMemoryExplorerModule(
  options: DaemonMemoryExplorerOptions,
): RuntimeModule {
  let stopped = false;
  const admission = createDaemonBotMemoryAdmission(
    options.isBotsEnabled !== undefined
      ? { isBotsEnabled: options.isBotsEnabled }
      : {},
  );
  const resolveDataRoot =
    options.dataRootResolver ?? ((): string => options.dataRoot);

  const scopeDir = async (
    target: ExplorerMemoryTarget,
    dataRoot: string,
    context: CanopyHandlerContext,
  ): Promise<string> => {
    if (target.scope === 'user') return join(dataRoot, 'memory');
    if (target.scope === 'bot') {
      // Admitted Bot, local desktop caller, contained folder (CAN-9910 M-Bot).
      return admission.admit(dataRoot, target.botId, context);
    }
    if (options.workspaceKnown === undefined)
      throw workspaceMemoryUnavailable();
    if (!(await options.workspaceKnown(target.workspaceId, context))) {
      throw workspaceNotFound(target.workspaceId);
    }
    const dir = join(dataRoot, 'workspaces', target.workspaceId, 'memory');
    // Defense-in-depth: resolve() expands any `../` segments in workspaceId.
    // scopeDir is called outside the handlers' try-catch, so throw the typed
    // protocol error directly (no host path in message, matches not_found intent).
    if (!resolve(dir).startsWith(resolve(join(dataRoot, 'workspaces')) + sep)) {
      throw entryNotFound();
    }
    return dir;
  };

  const gateCurrent = botGateCheck(options.checkBotGateGeneration);

  const withScope = async <T>(
    {
      target,
      botGateGeneration,
    }: { target: ExplorerMemoryTarget; botGateGeneration?: string | undefined },
    context: CanopyHandlerContext,
    run: (scope: LocalMemoryWriteTarget) => Promise<T>,
  ): Promise<T> => {
    if (stopped) throw explorerStopped();
    const dataRoot = resolveDataRoot();
    return runWithMemoryDataDir(dataRoot, async () => {
      const dir = await scopeDir(target, dataRoot, context);
      const scope = { dir, accountId: null, replicaHooks: null };
      try {
        const replica =
          target.scope === 'bot'
            ? null
            : (options.replicas?.resolveScope(target) ?? null);
        if (replica !== null && options.replicas)
          return await run({
            dir: replica.dir,
            accountId: replica.accountId,
            replicaHooks: options.replicas.replicaHooks,
          });
        if (target.scope !== 'bot')
          return await run({
            ...scope,
            beforeCommit: (): Promise<void> => {
              if (options.canWriteDeviceLocal?.(target) === false)
                throw new LocalMemoryReplicaUnavailableError();
              return Promise.resolve();
            },
          });
        return await runWhileBotOwnerAdmitted(
          admission,
          gateCurrent,
          { dataRoot, botId: target.botId, botGateGeneration },
          (stillAdmitted) =>
            run({
              ...scope,
              beforeCommit: async (): Promise<void> => {
                if (!(await stillAdmitted()))
                  throw new LocalMemoryWriteAdmissionError();
              },
            }),
        );
      } catch (error) {
        throw wrapExplorerError(error);
      }
    });
  };

  return defineRuntimeModule({
    name: 'core.memory.explorer',
    plane: 'core',
    services: [
      {
        name: 'core.memory.explorer',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: {
        'core.memory.document.list':
          CORE_MEMORY_EXPLORER_QUERY_DEFINITIONS['core.memory.document.list'],
        'core.memory.document.read':
          CORE_MEMORY_EXPLORER_QUERY_DEFINITIONS['core.memory.document.read'],
      },
      instructions: {
        ...CORE_MEMORY_BOT_USAGE_INSTRUCTIONS,
        'core.memory.document.write':
          CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS[
            'core.memory.document.write'
          ],
        'core.memory.document.delete':
          CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS[
            'core.memory.document.delete'
          ],
        'core.memory.item.update':
          CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS[
            'core.memory.item.update'
          ],
        'core.memory.item.delete':
          CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS[
            'core.memory.item.delete'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {
        'core.memory.document.list': (params, context) =>
          withScope(params, context, async ({ dir }) => {
            const files = await listLocalMemoryFiles(dir, {
              onTooManyFiles: options.onTooManyFiles,
            });
            // Revision 2: the advisory usage Electron main used to read.
            return {
              files:
                params.revision === CORE_MEMORY_DOCUMENT_LIST_SCHEMA_REVISION
                  ? await withAdvisoryUsage(dir, files)
                  : files,
            };
          }),
        'core.memory.document.read': (params, context) =>
          withScope(params, context, ({ dir }) =>
            readLocalMemoryDocument(dir, params.fileKey, parseDoc),
          ),
      },
      instructions: {
        'core.memory.entry.recordBotUsage': (params, context) =>
          withScope(params, context, async ({ dir, beforeCommit }) => {
            assertAdmittedWriter(
              'bot_memory',
              'daemon',
              'packages/memory-store/src/usage.ts',
              STORAGE_OWNERSHIP,
            );
            // Usage has its own cross-process lock. Supply the same live
            // owner check at lock acquisition and every rename attempt.
            if (!beforeCommit) throw botMemoryUnavailable();
            let refused = false;
            const admitted = async (): Promise<boolean> => {
              if (refused) return false;
              try {
                await beforeCommit();
                return true;
              } catch {
                refused = true;
                return false;
              }
            };
            const { change } = params;
            if (change.kind === 'seed')
              await seedEntry(dir, change.fileKey, admitted);
            else await recordUsage(dir, change.fileKeys, admitted);
            if (refused) throw botMemoryUnavailable();
            return {};
          }),
        'core.memory.document.write': (params, context) =>
          withScope(params, context, (scope) => {
            const { fileKey, revision, body, title } = params;
            return updateLocalMemoryFile(
              scope,
              {
                fileKey,
                revision,
                body,
                ...(title !== undefined ? { title } : {}),
              },
              parseDoc,
            );
          }),
        'core.memory.document.delete': (params, context) =>
          withScope(params, context, async (scope) => {
            const { fileKey, revision } = params;
            await deleteLocalMemoryFile(scope, { fileKey, revision });
            return {};
          }),
        'core.memory.item.update': (params, context) =>
          withScope(params, context, (scope) => {
            const { fileKey, itemId, revision, text } = params;
            return mutateLocalMemoryItem(
              scope,
              { fileKey, itemId, revision, text },
              parseDoc,
            );
          }),
        'core.memory.item.delete': (params, context) =>
          withScope(params, context, (scope) => {
            const { fileKey, itemId, revision } = params;
            return mutateLocalMemoryItem(
              scope,
              { fileKey, itemId, revision },
              parseDoc,
            );
          }),
      },
      streams: {},
    },
    schemaRevisions: {
      'core.memory.document.list': CORE_MEMORY_DOCUMENT_LIST_SCHEMA_REVISION,
    },
  });
}

/** Asks the desktop owner whether a Bot request's Labs generation is live. */
export type BotGateGenerationCheck = (generation: string) => Promise<boolean>;

/**
 * The disk mirror can lag a Labs snapshot. Ask the proven desktop owner
 * after the registry and containment reads, inside each commit check.
 * Standalone hosts with no owner serve only unbound requests.
 */
export function botGateCheck(
  check: BotGateGenerationCheck | undefined,
): (generation: string | undefined) => Promise<boolean> {
  return async (generation) => {
    if (!check) return generation === undefined;
    if (generation === undefined) return false;
    try {
      return await check(generation);
    } catch {
      return false;
    }
  };
}

/**
 * Runs a Bot-scope operation under M-Bot's live admission (CAN-9910): the
 * registry lock barrier from scope preparation through each commit, the
 * registry, containment and owner generation rechecked before every commit,
 * and once more before the result is returned. Fails closed.
 *
 * `recheckAfterRun: false` skips that last check, for a caller whose result
 * is a keyed transaction outcome: a refusal there would be cached for work
 * that already committed. Such a caller checks admission at reply time
 * itself, outside the outcome.
 */
export async function runWhileBotOwnerAdmitted<T>(
  admission: DaemonBotMemoryAdmission,
  gateCurrent: (generation: string | undefined) => Promise<boolean>,
  bot: {
    readonly dataRoot: string;
    readonly botId: string;
    readonly botGateGeneration: string | undefined;
  },
  run: (stillAdmitted: () => Promise<boolean>) => Promise<T>,
  { recheckAfterRun = true }: { readonly recheckAfterRun?: boolean } = {},
): Promise<T> {
  const { dataRoot, botId, botGateGeneration } = bot;
  const registry = join(dataRoot, 'bots.json');
  const stillAdmitted = async (): Promise<boolean> => {
    try {
      // Registry writers replace the file atomically. Also reject a
      // change during confirmation on reads outside the write lock.
      // No async gap after the owner's live generation check.
      const before = statSync(registry, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (
        !(await admission.stillAdmitted(dataRoot, botId)) ||
        !(await gateCurrent(botGateGeneration))
      )
        return false;
      const after = statSync(registry, {
        bigint: true,
        throwIfNoEntry: false,
      });
      return (
        before?.dev === after?.dev &&
        before?.ino === after?.ino &&
        before?.ctimeNs === after?.ctimeNs &&
        before?.size === after?.size
      );
    } catch {
      return false;
    }
  };
  // Use the tombstone writer's lock from scope preparation through the
  // actual rename/unlink, including read backfills and retry attempts.
  const result = await runWithMemoryWriteBarrier(
    (critical) =>
      withBotRegistryFileLock(registry, critical, {
        createDirectory: false,
      }),
    () => runWithMemoryWriteAdmission(stillAdmitted, () => run(stillAdmitted)),
  );
  if (recheckAfterRun && !(await stillAdmitted())) throw botMemoryUnavailable();
  return result;
}

/**
 * Device-local Bot memory admission on the daemon (CAN-9910 M-Bot): one
 * policy for every Bot-scope Explorer, snapshot and consolidation operation.
 *
 * A Bot is admitted while the live Bots Labs gate is on (the same
 * `labs-experiments/bots-effective.json` signal the daemon Bots bundle reads,
 * which Electron main keeps current) and `bots.json` lists the Bot as active,
 * read through the shared daemon memory policy. Only a caller on this
 * device's desktop may reach Bot memory; remote devices and other interfaces
 * are refused. Writes recheck admission and folder containment under the
 * scope's write lock, right before each commit.
 */

/** Whether the Bots Labs experiment is on now. */
export type BotsEnabledCheck = () => boolean | Promise<boolean>;

const REMOTE_DEVICE_PRINCIPAL_PREFIX = 'remote-device:';

/**
 * The Bot is not admitted now. `capability_unavailable` with `never`, the
 * refusal the daemon has always given an unadmitted Bot write; Electron main
 * never reruns a Bot-scope refusal in process.
 */
export function botMemoryUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This Bot memory is not available.',
    retry: { kind: 'never' },
  });
}

function botMemorySenderRefused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: 'Bot memory is only served to this device.',
    retry: { kind: 'never' },
  });
}

function botMemoryNotFound(coded: boolean): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'This memory scope could not be accessed.',
    ...(coded ? { code: 'core.memory.entry.notFound' as const } : {}),
    retry: { kind: 'never' },
  });
}

export interface AdmitOptions {
  /**
   * Whether the operation declares `core.memory.entry.notFound`; when it
   * does not, a folder that is not the Bot's own is refused `not_found`
   * without a code. Defaults to `true`.
   */
  readonly entryNotFoundCode?: boolean;
}

export interface DaemonBotMemoryAdmission {
  /** Whether `botId` is admitted under `dataRoot` now. */
  isAdmitted(dataRoot: string, botId: string): Promise<boolean>;
  /**
   * The Bot's contained memory folder for a local desktop caller while the
   * Bot is admitted; a typed refusal otherwise, never a host path.
   */
  admit(
    dataRoot: string,
    botId: string,
    context: CanopyHandlerContext,
    options?: AdmitOptions,
  ): Promise<string>;
  /** Admitted now and its folder still contained: the under-lock recheck. */
  stillAdmitted(dataRoot: string, botId: string): Promise<boolean>;
  /**
   * Runs `write` so every memory commit inside it first rechecks admission
   * and containment under the scope lock (`assertMemoryWriteAdmitted`).
   */
  whileAdmitted<T>(
    dataRoot: string,
    botId: string,
    write: () => Promise<T>,
  ): Promise<T>;
}

async function contained(dir: string, dataRoot: string): Promise<boolean> {
  try {
    await assertBotMemoryScopePathContained(dir, dataRoot);
    return true;
  } catch {
    return false;
  }
}

export function createDaemonBotMemoryAdmission(
  options: { readonly isBotsEnabled?: BotsEnabledCheck } = {},
): DaemonBotMemoryAdmission {
  const policies = new Map<
    string,
    ReturnType<typeof createDaemonLocalMemoryPolicy>
  >();
  const policyFor = (
    dataRoot: string,
  ): ReturnType<typeof createDaemonLocalMemoryPolicy> => {
    let policy = policies.get(dataRoot);
    if (policy === undefined) {
      policy = createDaemonLocalMemoryPolicy({
        dataRoot,
        isBotsEnabled:
          options.isBotsEnabled ?? createLabsChoicesBotsGate(dataRoot).refresh,
      });
      policies.set(dataRoot, policy);
    }
    return policy;
  };

  const isAdmitted = async (
    dataRoot: string,
    botId: string,
  ): Promise<boolean> => {
    if (!isBotId(botId)) return false;
    const projectId = projectIdForBotId(botId);
    try {
      const resolved = await policyFor(dataRoot).policy({
        projectId,
        worktreeId: projectId,
      });
      return resolved.kind === 'bot' && resolved.botId === botId;
    } catch {
      return false;
    }
  };

  const stillAdmitted = async (
    dataRoot: string,
    botId: string,
  ): Promise<boolean> =>
    isBotId(botId) &&
    (await isAdmitted(dataRoot, botId)) &&
    (await contained(botMemoryDirUnder(dataRoot, botId), dataRoot));

  return {
    isAdmitted,
    stillAdmitted,
    async admit(dataRoot, botId, context, admitOptions = {}) {
      const { caller } = context;
      if (
        caller.interfaceKind !== 'desktop' ||
        caller.principalId.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX)
      ) {
        throw botMemorySenderRefused();
      }
      if (!isBotId(botId) || !(await isAdmitted(dataRoot, botId)))
        throw botMemoryUnavailable();
      const dir = botMemoryDirUnder(dataRoot, botId);
      if (!(await contained(dir, dataRoot)))
        throw botMemoryNotFound(admitOptions.entryNotFoundCode ?? true);
      return dir;
    },
    whileAdmitted(dataRoot, botId, write) {
      return runWithMemoryWriteAdmission(
        () => stillAdmitted(dataRoot, botId),
        write,
      );
    },
  };
}
