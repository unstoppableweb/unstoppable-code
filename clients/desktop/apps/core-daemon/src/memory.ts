import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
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
  type InboxNoteTarget,
} from '@canopy/memory-store/store';
import { CORE_MEMORY_TOOLS_REPLICA_SCHEMA_REVISION } from '@canopy/protocol/canopy-core';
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
import type { DaemonMemoryToolsReplicas } from './memory-sync';
import type { DaemonMemoryConsolidationShared } from './memory-consolidation-run';

export { CORE_MEMORY_CONSOLIDATION_STATUS_CALLER_GRANTS };
export { CORE_MEMORY_TOOLS_CALLER_GRANTS };

/** A named account this daemon cannot confirm now (signed out, switched). */
function replicaAccountChanged(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'The memory account could not be confirmed.',
    retry: { kind: 'never' },
  });
}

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
   * retargets on every routing change it sees. The tools use it for calls
   * that name the signed-in account (revision 2).
   */
  readonly replicas?: DaemonMemoryToolsReplicas;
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

  type AccountScope = Exclude<LocalMemoryScopeRequest, { scope: 'bot' }>;
  // Revision 2 (CAN-9910): a named account is served where it keeps the scope
  // (replica, else device-local); else refused. Unnamed calls: as before.
  const replicaFor = (
    scope: AccountScope,
    accountId: string,
  ): { dir: string } | null => {
    if (!options.replicas) throw replicaAccountChanged();
    const replica = options.replicas.resolveScope(scope);
    if (replica !== null && replica.accountId !== accountId)
      throw replicaAccountChanged();
    return replica;
  };
  const accountDir = (scope: AccountScope, accountId?: string): string =>
    (accountId !== undefined && replicaFor(scope, accountId)?.dir) ||
    resolveScopeDir(scope);
  const confirmed = async (
    accountId?: string,
    routing?: number,
  ): Promise<void> => {
    if (accountId === undefined) return;
    if (
      !(await options.replicas?.confirmAccount(accountId)) ||
      (routing !== undefined && routing !== options.replicas?.routingVersion())
    )
      throw replicaAccountChanged();
  };
  const usageDir = (scope: AccountScope, accountId?: string): string | null => {
    try {
      return accountDir(scope, accountId);
    } catch {
      return null;
    }
  };
  const yes = (): boolean => true;
  const no = (): boolean => false;

  // A named write: account confirmed, same folder (and routing, if pinned).
  const admission =
    (
      scope: AccountScope,
      accountId: string,
      target: string,
      routing?: number,
    ) =>
    async (): Promise<boolean> =>
      (await confirmed(accountId, routing).then(yes, no)) &&
      usageDir(scope, accountId) === target;

  const withDataRoot = <T>(fn: () => Promise<T>): Promise<T> =>
    runWithMemoryDataDir(options.dataRoot, fn);

  const store: CoreMemoryStorePort = {
    saveNote: (scope, note, maySave, accountId, routing) =>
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
        // Before the store prepares the scope, then at its lock and at each
        // write it makes (outbox, inbox file).
        await confirmed(accountId, routing);
        const saveDir = accountDir(scope, accountId);
        // A refusal under the lock is the answer, not a blank save.
        let refusal: Error | undefined;
        const target = (): InboxNoteTarget => {
          try {
            const replica =
              accountId === undefined ? null : replicaFor(scope, accountId);
            return replica === null
              ? { dir, location: 'device-local', signedInAccountId: null }
              : {
                  dir: replica.dir,
                  location: 'account-replica',
                  signedInAccountId: accountId ?? null,
                };
          } catch (error) {
            if (error instanceof Error) refusal ??= error;
            throw error;
          }
        };
        const fileKey = await saveInboxNote(
          target,
          note,
          async () => {
            if (maySave && !(await maySave())) return false;
            const { location } = target();
            return (
              location === 'account-replica' ||
              (options.canWriteDeviceLocal?.(scope) ?? true)
            );
          },
          accountId === undefined
            ? undefined
            : {
                replicaHooks: ():
                  | DaemonMemoryToolsReplicas['replicaHooks']
                  | null => options.replicas?.replicaHooks ?? null,
                writeAdmission: admission(scope, accountId, saveDir, routing),
              },
        );
        // A named account's save that did not land (its scope moved) refuses.
        if (!fileKey && (refusal || accountId !== undefined))
          throw refusal ?? replicaAccountChanged();
        return fileKey;
      }),

    search: (scopes, query, accountId) =>
      withDataRoot(async () => {
        const botScopes = scopes.filter(
          (
            scope,
          ): scope is Extract<LocalMemoryScopeRequest, { scope: 'bot' }> =>
            scope.scope === 'bot',
        );
        await confirmed(accountId);
        const dirs = await Promise.all(
          scopes.map(async (scope) => {
            if (scope.scope !== 'bot')
              return { scope: scope.scope, dir: accountDir(scope, accountId) };
            const dir = resolveScopeDir(scope);
            await assertBotMemoryScopePathContained(dir, options.dataRoot);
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

    readFile: (scope, fileKey, accountId) =>
      withDataRoot(async () => {
        const dir = resolveScopeDir(scope);
        if (scope.scope === 'bot') {
          await assertBotMemoryScopePathContained(dir, options.dataRoot);
          const content = await readMemoryFile(dir, fileKey);
          await assertBotAdmitted(scope.botId);
          return content;
        }
        if (accountId === undefined) return readMemoryFile(dir, fileKey);
        await confirmed(accountId);
        return readMemoryFile(accountDir(scope, accountId), fileKey);
      }),

    recordUsage: (scope, fileKeys, accountId, routing) =>
      withDataRoot(async () => {
        const dir = resolveScopeDir(scope);
        if (scope.scope === 'bot') {
          await assertBotMemoryScopePathContained(dir, options.dataRoot);
          await recordUsage(dir, fileKeys, () => isBotAdmitted(scope.botId));
          return;
        }
        if (accountId === undefined) {
          await recordUsage(dir, fileKeys);
          return;
        }
        // Admitted first, then at each lock and rename (local and outbox,
        // design §15); a refusal of either write refuses the read.
        await confirmed(accountId, routing);
        const target = usageDir(scope, accountId);
        if (target === null) throw replicaAccountChanged();
        const admitted = admission(scope, accountId, target, routing);
        let refused = false;
        const deltas: [ReadonlyMap<string, number>, string][] = [];
        await recordUsage(
          target,
          fileKeys,
          async () => {
            if (await admitted()) return true;
            refused = true;
            return false;
          },
          (_dir, counts, at) => {
            deltas.push([counts, at]);
          },
        );
        if (refused) throw replicaAccountChanged();
        for (const [counts, at] of deltas) {
          const hooks = options.replicas?.replicaHooks;
          if (
            (await hooks?.recordUsageDeltas?.(target, counts, at, admitted)) ===
            false
          )
            throw replicaAccountChanged();
        }
      }),

    seedUsage: (scope, fileKey, accountId, routing) =>
      withDataRoot(async () => {
        const dir = resolveScopeDir(scope);
        if (scope.scope === 'bot') {
          await assertBotMemoryScopePathContained(dir, options.dataRoot);
          await seedEntry(dir, fileKey, () => isBotAdmitted(scope.botId));
          return;
        }
        const target = usageDir(scope, accountId);
        if (target === null) return;
        await seedEntry(
          target,
          fileKey,
          accountId === undefined
            ? undefined
            : admission(scope, accountId, target, routing),
        );
      }),

    confirmAccount: (accountId, routing) =>
      withDataRoot(() => confirmed(accountId, routing)),
    routingMark: () => options.replicas?.routingVersion() ?? 0,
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
    ...(options.replicas && {
      // All three take `replicaAccountId`; the daemon emits no read pages.
      schemaRevisions: {
        'core.memory.search': CORE_MEMORY_TOOLS_REPLICA_SCHEMA_REVISION,
        'core.memory.entry.get': CORE_MEMORY_TOOLS_REPLICA_SCHEMA_REVISION,
        'core.memory.entry.append': CORE_MEMORY_TOOLS_REPLICA_SCHEMA_REVISION,
      },
    }),
  });
}

/** `core.memory.{search,entry.get,entry.append,scopes.list,scope.events}` (CAN-9910 M1b). */
export function createDaemonMemoryModuleForDaemon(
  dataRoot: string,
  authorityId: string,
  loader?: CoreWorkspaceReadsLoader,
  canWriteDeviceLocal?: DaemonMemoryModuleOptions['canWriteDeviceLocal'],
  replicas?: DaemonMemoryToolsReplicas,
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
