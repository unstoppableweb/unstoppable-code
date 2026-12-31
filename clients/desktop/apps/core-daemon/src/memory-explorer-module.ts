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

export const CORE_MEMORY_EXPLORER_CALLER_GRANTS = [
  MEMORY_GRANTS.read,
  MEMORY_GRANTS.write,
] as const;

export const CORE_MEMORY_EXPLORER_OPERATIONS = [
  'core.memory.document.list',
  'core.memory.document.read',
  'core.memory.document.write',
  'core.memory.document.delete',
  'core.memory.item.update',
  'core.memory.item.delete',
] as const;

export const CORE_MEMORY_EXPLORER_WRITE_OPERATIONS = [
  'core.memory.document.write',
  'core.memory.document.delete',
  'core.memory.item.update',
  'core.memory.item.delete',
] as const;

export interface DaemonMemoryReplicaScope {
  readonly dir: string;
  readonly accountId: string;
}

export interface DaemonMemoryReplicas {
  resolveScope(target: ExplorerMemoryTarget): DaemonMemoryReplicaScope | null;
  onRoutingChanged?(listener: () => void): () => void;
  readonly replicaHooks: MemoryReplicaHooks;
}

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
  readonly replicas?: DaemonMemoryReplicas;
  readonly dataRoot: string;
  readonly dataRootResolver?: () => string;
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  readonly onTooManyFiles?: (scopeDir: string, fileCount: number) => void;
  readonly isBotsEnabled?: BotsEnabledCheck;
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
    return new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The memory scope lock is held by another writer. Try again.',
      retry: { kind: 'same_idempotency_key' },
    });
  }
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
  if (error instanceof Error && 'code' in error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return entryNotFound();
    }
  }
  return canopyInternalError('An unexpected memory error occurred.', error);
}

function parseDoc(
  fileKey: string,
  content: string,
): Promise<ParsedMemoryDocument> {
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
      return admission.admit(dataRoot, target.botId, context);
    }
    if (options.workspaceKnown === undefined)
      throw workspaceMemoryUnavailable();
    if (!(await options.workspaceKnown(target.workspaceId, context))) {
      throw workspaceNotFound(target.workspaceId);
    }
    const dir = join(dataRoot, 'workspaces', target.workspaceId, 'memory');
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

  const stillServed = <T>(
    { dir, accountId }: LocalMemoryWriteTarget,
    value: T,
  ): T => {
    if (
      accountId !== null &&
      options.replicas?.replicaHooks.replicaAccountId(dir) !== accountId
    )
      throw new LocalMemoryReplicaUnavailableError();
    return value;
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
          withScope(params, context, async (scope) => {
            const { dir } = scope;
            const files = await listLocalMemoryFiles(dir, {
              onTooManyFiles: options.onTooManyFiles,
            });
            return stillServed(scope, {
              files:
                params.revision === CORE_MEMORY_DOCUMENT_LIST_SCHEMA_REVISION
                  ? await withAdvisoryUsage(dir, files)
                  : files,
            });
          }),
        'core.memory.document.read': (params, context) =>
          withScope(params, context, async (scope) =>
            stillServed(
              scope,
              await readLocalMemoryDocument(scope, params.fileKey, parseDoc),
            ),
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

export type BotGateGenerationCheck = (generation: string) => Promise<boolean>;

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

export type BotsEnabledCheck = () => boolean | Promise<boolean>;

const REMOTE_DEVICE_PRINCIPAL_PREFIX = 'remote-device:';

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
  readonly entryNotFoundCode?: boolean;
}

export interface DaemonBotMemoryAdmission {
  isAdmitted(dataRoot: string, botId: string): Promise<boolean>;
  admit(
    dataRoot: string,
    botId: string,
    context: CanopyHandlerContext,
    options?: AdmitOptions,
  ): Promise<string>;
  stillAdmitted(dataRoot: string, botId: string): Promise<boolean>;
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
