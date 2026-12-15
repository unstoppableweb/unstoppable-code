import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { CanopyHandlerContext, RuntimeModule } from '@canopy/core-runtime';
import {
  BotMemoryUnavailableError,
  CORE_MEMORY_TOOLS_CALLER_GRANTS,
  createCoreMemoryModule,
  createDaemonLocalMemoryPolicy,
  createMemoryScopeWatchRegistry,
  type BotMemoryTurn,
  type BotPinnedMemoryAccess,
  type CoreMemoryStorePort,
  type LocalMemoryScopeRequest,
  type MemoryScopeWatchRegistry,
} from '@canopy/core-runtime/node/memory';
import type { CoreWorkspaceReadsLoader } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import { createLabsChoicesBotsGate } from '@canopy/core-runtime/node/bots/labs-gate';
import {
  botMemoryDirUnder,
  runWithMemoryDataDir,
} from '@canopy/memory-store/bot-memory-paths';
import {
  assertBotMemoryScopePathContained,
  MemoryPathNotContainedError,
} from '@canopy/memory-store/memory-files';
import { LocalMemoryScopeReadOnlyError } from '@canopy/memory-store/scope-manifest';
import {
  readMemoryFile,
  saveInboxNote,
  searchMemory,
} from '@canopy/memory-store/store';
import {
  flushPendingUsage,
  recordUsage,
  seedEntry,
} from '@canopy/memory-store/usage';
import { projectIdForBotId, type BotId } from '@canopy/protocol/chat-targets';
import {
  CORE_MEMORY_CONSOLIDATION_STATUS_CALLER_GRANTS,
  createDaemonMemoryConsolidationStatusModule,
} from './memory-consolidation-status-module';
import { workspaceListedBy } from './memory-maintenance-reads';
import type { DaemonMemoryReplicas } from './memory-explorer-module';
import type { DaemonMemoryConsolidationShared } from './memory-consolidation-run';

export { CORE_MEMORY_CONSOLIDATION_STATUS_CALLER_GRANTS };
export { CORE_MEMORY_TOOLS_CALLER_GRANTS };

/** `core.memory.consolidation.status.get` on the daemon (CAN-9910 M2a). */
export function createDaemonMemoryConsolidationModule(
  dataRoot: string,
  loader?: CoreWorkspaceReadsLoader,
  shared?: DaemonMemoryConsolidationShared,
): RuntimeModule {
  return createDaemonMemoryConsolidationStatusModule({
    dataRoot,
    ...shared,
    ...(loader !== undefined
      ? { workspaceKnown: workspaceListedBy(loader) }
      : {}),
  });
}

export interface DaemonMemoryModuleOptions {
  readonly canWriteDeviceLocal?: (target: LocalMemoryScopeRequest) => boolean;
  /** The data root Electron main keeps its device-local memory under. */
  readonly dataRoot: string;
  /** The daemon's authority ID for authenticating `agent-action:<chatId>` callers. */
  readonly authorityId: string;
  /**
   * Whether the project is one the daemon's own read-only workspace reads list.
   * Absent, workspace scope streams are refused `capability_unavailable`.
   */
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  /**
   * Production supplies the live Labs gate for scope lists and watches.
   * Direct module fixtures default to enabled. Bot tool calls also require
   * `isLocalPersonBotTurn` and fail closed without it.
   */
  readonly isBotsEnabled?: () => boolean | Promise<boolean>;
  /** Optional turn-origin check for Bot agent tool calls; absent fails closed. */
  readonly isLocalPersonBotTurn?: (turn: BotMemoryTurn) => Promise<boolean>;
  /** Optional pinned-project access for Bot agent tool calls. */
  readonly pinnedMemory?: BotPinnedMemoryAccess;
  /** Optional watch debounce override (milliseconds) for tests. */
  readonly watchDebounceMs?: number;
  /** Optional watch retry backoff overrides (milliseconds) for tests. */
  readonly watchRetryMinMs?: number;
  readonly watchRetryMaxMs?: number;
  /** Optional shared watch registry so callers can observe or notify changes. */
  readonly watchRegistry?: MemoryScopeWatchRegistry;
  /**
   * The signed-in account's replicas (CAN-9910 PR1): the scope event stream
   * watches the replica a user or project scope resolves to. Electron main
   * reopens its stream when its projected path changes; the daemon also
   * retargets on every routing change it sees.
   */
  readonly replicas?: DaemonMemoryReplicas;
}

function scopeDirFor(dataRoot: string, scope: LocalMemoryScopeRequest): string {
  if (scope.scope === 'user') return join(dataRoot, 'memory');
  if (scope.scope === 'bot') return botMemoryDirUnder(dataRoot, scope.botId);
  const workspacesRoot = resolve(dataRoot, 'workspaces');
  const candidate = resolve(workspacesRoot, scope.workspaceId, 'memory');
  const rel = relative(workspacesRoot, candidate);
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    rel.includes('\0') ||
    /^[a-zA-Z]:/.test(rel)
  ) {
    throw new MemoryPathNotContainedError(
      'Workspace memory path escapes workspaces root.',
    );
  }
  return candidate;
}

/**
 * Composes `core.memory.search`, `core.memory.entry.get`,
 * `core.memory.entry.append`, `core.memory.scopes.list`, and
 * `core.memory.scope.events` over the daemon's device-local memory store
 * (CAN-9910 M1b).
 */
export function createDaemonMemoryModule(
  options: DaemonMemoryModuleOptions,
): RuntimeModule {
  const policy = createDaemonLocalMemoryPolicy({
    dataRoot: options.dataRoot,
    isBotsEnabled: options.isBotsEnabled ?? ((): boolean => true),
    ...(options.isLocalPersonBotTurn !== undefined
      ? { isLocalPersonBotTurn: options.isLocalPersonBotTurn }
      : {}),
    ...(options.pinnedMemory !== undefined
      ? { pinnedMemory: options.pinnedMemory }
      : {}),
    isReadOnlyError: (error) => error instanceof LocalMemoryScopeReadOnlyError,
    isBotUnavailableError: (error) =>
      error instanceof BotMemoryUnavailableError,
    isPathNotContainedError: (error) =>
      error instanceof MemoryPathNotContainedError,
  });

  const isBotAdmitted = async (botId: BotId): Promise<boolean> => {
    const projectId = projectIdForBotId(botId);
    const resolved = await policy.policy({ projectId, worktreeId: projectId });
    return resolved.kind === 'bot' && resolved.botId === botId;
  };

  const assertBotAdmitted = async (botId: BotId): Promise<void> => {
    if (!(await isBotAdmitted(botId))) throw new BotMemoryUnavailableError();
  };

  const resolveScopeDir = (scope: LocalMemoryScopeRequest): string =>
    scopeDirFor(options.dataRoot, scope);

  const withDataRoot = <T>(fn: () => Promise<T>): Promise<T> =>
    runWithMemoryDataDir(options.dataRoot, fn);

  const store: CoreMemoryStorePort = {
    saveNote: (scope, note, maySave) =>
      withDataRoot(async () => {
        const dir = resolveScopeDir(scope);
        if (scope.scope === 'bot') {
          await assertBotMemoryScopePathContained(dir, options.dataRoot);
          let refused = false;
          const fileKey = await saveInboxNote(
            () => ({ dir, location: 'device-local', signedInAccountId: null }),
            note,
            async () => {
              if (!(await isBotAdmitted(scope.botId))) {
                refused = true;
                return false;
              }
              return maySave ? maySave() : true;
            },
          );
          if (refused) throw new BotMemoryUnavailableError();
          return fileKey;
        }
        return saveInboxNote(
          () => ({ dir, location: 'device-local', signedInAccountId: null }),
          note,
          async () =>
            (!maySave || (await maySave())) &&
            (options.canWriteDeviceLocal?.(scope) ?? true),
        );
      }),

    search: (scopes, query) =>
      withDataRoot(async () => {
        const botScopes = scopes.filter(
          (
            scope,
          ): scope is Extract<LocalMemoryScopeRequest, { scope: 'bot' }> =>
            scope.scope === 'bot',
        );
        const dirs = await Promise.all(
          scopes.map(async (scope) => {
            const dir = resolveScopeDir(scope);
            if (scope.scope === 'bot') {
              await assertBotMemoryScopePathContained(dir, options.dataRoot);
            }
            return { scope: scope.scope, dir };
          }),
        );
        const hits = await searchMemory(dirs, query);
        // Re-check Bot admission after the search completes (CAN-8146).
        for (const botScope of botScopes) {
          await assertBotAdmitted(botScope.botId);
        }
        return hits;
      }),

    readFile: (scope, fileKey) =>
      withDataRoot(async () => {
        const dir = resolveScopeDir(scope);
        if (scope.scope === 'bot') {
          await assertBotMemoryScopePathContained(dir, options.dataRoot);
          const content = await readMemoryFile(dir, fileKey);
          await assertBotAdmitted(scope.botId);
          return content;
        }
        return readMemoryFile(dir, fileKey);
      }),

    recordUsage: (scope, fileKeys) =>
      withDataRoot(async () => {
        const dir = resolveScopeDir(scope);
        if (scope.scope === 'bot') {
          await assertBotMemoryScopePathContained(dir, options.dataRoot);
          await recordUsage(dir, fileKeys, () => isBotAdmitted(scope.botId));
          return;
        }
        await recordUsage(dir, fileKeys);
      }),

    seedUsage: (scope, fileKey) =>
      withDataRoot(async () => {
        const dir = resolveScopeDir(scope);
        if (scope.scope === 'bot') {
          await assertBotMemoryScopePathContained(dir, options.dataRoot);
          await seedEntry(dir, fileKey, () => isBotAdmitted(scope.botId));
          return;
        }
        await seedEntry(dir, fileKey);
      }),
  };

  const watchRegistry =
    options.watchRegistry ??
    createMemoryScopeWatchRegistry({
      scopeDir: (scope) =>
        (scope.scope !== 'bot' && options.replicas?.resolveScope(scope)?.dir) ||
        resolveScopeDir(scope),
      caseSensitivePaths: hostOperatingSystem() === 'linux',
      assertBotScopeContained: (dir) =>
        assertBotMemoryScopePathContained(dir, options.dataRoot),
      isBotScopeAdmitted: (botId) => isBotAdmitted(botId),
      ...(options.watchDebounceMs !== undefined
        ? { debounceMs: options.watchDebounceMs }
        : {}),
      ...(options.watchRetryMinMs !== undefined
        ? { retryMinMs: options.watchRetryMinMs }
        : {}),
      ...(options.watchRetryMaxMs !== undefined
        ? { retryMaxMs: options.watchRetryMaxMs }
        : {}),
    });

  // A scope whose replica routing changes is rewatched at its new folder (or
  // suspended while unsettled), even when the desktop's projection is the same.
  const stopRetargeting = options.replicas?.onRoutingChanged?.(() =>
    watchRegistry.retargetScopes(),
  );

  return createCoreMemoryModule({
    policy,
    store,
    watchRegistry,
    trustedAuthorityId: options.authorityId,
    ...(options.workspaceKnown !== undefined
      ? { workspaceKnown: options.workspaceKnown }
      : {}),
    assertBotStreamAdmitted: async (target) => {
      const dir = resolveScopeDir(target);
      await assertBotMemoryScopePathContained(dir, options.dataRoot);
      await assertBotAdmitted(target.botId);
    },
    onStop: () => {
      stopRetargeting?.();
      return withDataRoot(() => flushPendingUsage());
    },
  });
}

/** `core.memory.{search,entry.get,entry.append,scopes.list,scope.events}` (CAN-9910 M1b). */
export function createDaemonMemoryModuleForDaemon(
  dataRoot: string,
  authorityId: string,
  loader?: CoreWorkspaceReadsLoader,
  canWriteDeviceLocal?: DaemonMemoryModuleOptions['canWriteDeviceLocal'],
  replicas?: DaemonMemoryReplicas,
): RuntimeModule {
  return createDaemonMemoryModule({
    dataRoot,
    authorityId,
    canWriteDeviceLocal,
    ...(replicas && { replicas }),
    // The live Bots Labs gate Electron main keeps current, never a default
    // `true` (CAN-9910 M-Bot): scope lists and Bot scope streams fail closed.
    isBotsEnabled: createLabsChoicesBotsGate(dataRoot).refresh,
    ...(loader !== undefined
      ? { workspaceKnown: workspaceListedBy(loader) }
      : {}),
  });
}
