import { join } from 'node:path';
import {
  CanopyOperationError,
  canopyInternalError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations';
import {
  CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS,
  MEMORY_GRANTS,
  type ExplorerMemoryTarget,
} from '@canopy/protocol/canopy-core';
import { runWithMemoryDataDir } from '@canopy/memory-store/bot-memory-paths';
import {
  beginLocalMemoryConsolidationRun,
  endLocalMemoryConsolidationRun,
} from '@canopy/memory-store/sync/consolidation-run-tracker';
import {
  isNodeError,
  listMemoryReplacementFiles,
  memoryReplacementRevision,
} from '@canopy/memory-store/memory-replacement-files';
import {
  LocalMemoryRestoreError,
  LocalMemoryScopeChangedError,
  restoreLocalMemorySnapshot,
} from '@canopy/memory-store/snapshot-restore';
import {
  LocalMemoryScopeLockTimeoutError,
  LocalMemoryScopeLockCancelledError,
  LocalMemoryScopeLockLostError,
} from '@canopy/memory-store/scope-lock';
import {
  LocalMemorySnapshotNotFoundError,
  isLocalMemorySnapshotId,
} from '@canopy/memory-store/memory-snapshots';
import {
  LocalMemoryWriteAdmissionError,
  MemoryPathNotContainedError,
  runWithMemoryWriteAdmission,
} from '@canopy/memory-store/memory-files';
import type { CoreWorkspaceReadsLoader } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import { workspaceListedBy } from './memory-maintenance-reads';
import {
  botGateCheck,
  botMemoryUnavailable,
  createDaemonBotMemoryAdmission,
  runWhileBotOwnerAdmitted,
  type BotGateGenerationCheck,
  type BotsEnabledCheck,
  type DaemonMemoryReplicaScope,
  type DaemonMemoryReplicas,
} from './memory-explorer-module';

export const CORE_MEMORY_SNAPSHOT_RESTORE_CALLER_GRANTS = [
  MEMORY_GRANTS.read,
  MEMORY_GRANTS.write,
] as const;

export const CORE_MEMORY_SNAPSHOT_RESTORE_OPERATIONS = [
  'core.memory.snapshot.restore',
] as const;

export interface DaemonMemorySnapshotRestoreOptions {
  readonly dataRoot: string;
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
}

function restoreStopped(): CanopyOperationError {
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
    message: 'This service does not write project memory.',
    retry: { kind: 'never' },
  });
}

function snapshotNotFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'This memory snapshot was not found.',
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

/**
 * Maps a restore failure to its protocol error by type and code, never by
 * message, so a copy change cannot turn one failure into another.
 */
export function wrapRestoreError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  // Bot admission was revoked (or its folder moved) under the scope lock.
  if (error instanceof LocalMemoryWriteAdmissionError)
    return botMemoryUnavailable();
  if (error instanceof MemoryPathNotContainedError) return snapshotNotFound();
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
  if (error instanceof LocalMemorySnapshotNotFoundError) {
    return snapshotNotFound();
  }
  if (error instanceof LocalMemoryRestoreError) {
    // A restore that could not verify its own backup snapshot is not a
    // conflict the caller can resolve by listing again.
    if (error.code === 'snapshot-unverified') {
      return canopyInternalError(error.message, error);
    }
    return revisionConflict(error.message);
  }
  if (
    error instanceof LocalMemoryScopeChangedError ||
    isNodeError(error, 'ENOENT')
  ) {
    return revisionConflict(
      error instanceof Error ? error.message : 'Memory changed.',
    );
  }
  return canopyInternalError('An unexpected memory error occurred.', error);
}

function keyReused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });
}

/**
 * Whether the restore failed before it could write anything: the scope lock
 * was never taken (timed out or cancelled while waiting). A lost lock can
 * come after the backup or some restored files are written, so it is not.
 */
export function failedBeforeWrite(error: unknown): boolean {
  return (
    error instanceof LocalMemoryScopeLockTimeoutError ||
    error instanceof LocalMemoryScopeLockCancelledError
  );
}

export function createDaemonMemorySnapshotRestoreModule(
  dataRoot: string,
  loader?: CoreWorkspaceReadsLoader,
  isBotsEnabled?: BotsEnabledCheck,
  checkBotGateGeneration?: BotGateGenerationCheck,
  // The daemon's live replica registry: whether a user or workspace scope is
  // still this device's own folder (memory sync's canWriteDeviceLocal).
  canWriteDeviceLocal?: (target: ExplorerMemoryTarget) => boolean,
  // CAN-9910 PR1: the signed-in account's replica of a user or project
  // scope, restored here as a manual edit its sync engine commits.
  replicas?: DaemonMemoryReplicas,
): RuntimeModule {
  let stopped = false;
  // Bot scope: the live Bots gate, `labs-experiments/bots-effective.json`
  // under the data root unless a check is passed (CAN-9910 M-Bot).
  const admission = createDaemonBotMemoryAdmission(
    isBotsEnabled !== undefined ? { isBotsEnabled } : {},
  );
  // A desktop owner confirms the request's Labs generation, as for M-Bot
  // Explorer writes; a standalone host serves only unbound requests.
  const gateCurrent = botGateCheck(checkBotGateGeneration);
  // Only a failure that wrote nothing is forgotten, so the same key can run
  // again; every other failure stays the key's outcome, so a repeat replays
  // it and the key with other parameters is refused.
  const unwritten = new WeakSet<object>();
  const restores = new KeyedOutcomes<{
    status: 'restored' | 'skipped';
    reason: 'already-running' | null;
    previousSnapshotId: string | null;
  }>({
    reusedError: keyReused,
    forget: (error): boolean =>
      typeof error === 'object' && error !== null && unwritten.has(error),
  });

  const options: DaemonMemorySnapshotRestoreOptions = {
    dataRoot,
    ...(loader !== undefined
      ? { workspaceKnown: workspaceListedBy(loader) }
      : {}),
  };

  const assertWorkspaceKnown = async (
    workspaceId: string,
    context: CanopyHandlerContext,
  ): Promise<void> => {
    if (options.workspaceKnown === undefined)
      throw workspaceMemoryUnavailable();
    if (!(await options.workspaceKnown(workspaceId, context)))
      throw workspaceNotFound(workspaceId);
  };

  /**
   * A Bot restore runs under M-Bot's live admission: registry, containment
   * and the owner's generation are rechecked under the lock before each
   * forward commit. Its verified rollback runs without admission. This runs
   * inside the keyed outcome, so there is no recheck after the commit: a
   * committed restore keeps its success as the key's outcome, and each
   * caller's reply is checked by the handler, outside the outcome.
   */
  const write = <T>(
    target: ExplorerMemoryTarget,
    botGateGeneration: string | undefined,
    ownsScope: () => boolean,
    run: () => Promise<T>,
  ): Promise<T> =>
    target.scope === 'bot'
      ? runWhileBotOwnerAdmitted(
          admission,
          gateCurrent,
          {
            dataRoot: options.dataRoot,
            botId: target.botId,
            botGateGeneration,
          },
          run,
          { recheckAfterRun: false },
        )
      : // A user or project scope stays the folder it resolved to through
        // every forward write; the verified rollback runs without this.
        runWithMemoryWriteAdmission(ownsScope, run);

  /** Each Bot caller: admitted, and its generation live with the owner. */
  const admitBot = async (
    botId: string,
    botGateGeneration: string | undefined,
    context: CanopyHandlerContext,
  ): Promise<string> => {
    const dir = await admission.admit(options.dataRoot, botId, context);
    if (!(await gateCurrent(botGateGeneration))) throw botMemoryUnavailable();
    return dir;
  };

  return defineRuntimeModule({
    name: 'core.memory.snapshot.restore',
    plane: 'core',
    services: [
      {
        name: 'core.memory.snapshot.restore',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: {},
      instructions: {
        'core.memory.snapshot.restore':
          CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS[
            'core.memory.snapshot.restore'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.memory.snapshot.restore': async (params, context) => {
          const { target, snapshotId, expectedRevision, botGateGeneration } =
            params;
          // Admission belongs to each caller, including joins and replays.
          // Only the transaction and its outcome are shared by key.
          const replica =
            target.scope === 'bot'
              ? null
              : (replicas?.resolveScope(target) ?? null);
          const scopeDir =
            target.scope === 'bot'
              ? await admitBot(target.botId, botGateGeneration, context)
              : replica !== null
                ? replica.dir
                : target.scope === 'workspace'
                  ? join(
                      options.dataRoot,
                      'workspaces',
                      target.workspaceId,
                      'memory',
                    )
                  : join(options.dataRoot, 'memory');
          // The scope must still resolve to this folder, and a replica stay
          // the account's, under the lock, right before the first write and
          // through every forward write, or nothing more is written.
          const ownsScope = (): boolean => {
            if (target.scope === 'bot') return true;
            let now: DaemonMemoryReplicaScope | null;
            try {
              now = replicas?.resolveScope(target) ?? null;
            } catch {
              return false;
            }
            if (replica === null)
              return now === null && canWriteDeviceLocal?.(target) !== false;
            return (
              now?.dir === replica.dir &&
              now.accountId === replica.accountId &&
              replicas?.replicaHooks.replicaAccountId(replica.dir) ===
                replica.accountId
            );
          };
          const assertOwned = (): void => {
            if (!ownsScope())
              throw new LocalMemoryRestoreError('scope-changed');
          };
          const outcome = restores.run(context, params, async () => {
            if (stopped) throw restoreStopped();
            if (!isLocalMemorySnapshotId(snapshotId)) throw snapshotNotFound();
            if (target.scope === 'workspace')
              await assertWorkspaceKnown(target.workspaceId, context);
            // The daemon's one run registry (CAN-9910 MS(b)): no consolidate,
            // rebuild, first enable or other restore of this scope runs
            // while it is restored. Busy is answered as main answered it.
            if (!beginLocalMemoryConsolidationRun(scopeDir, 'restore'))
              return {
                status: 'skipped' as const,
                reason: 'already-running' as const,
                previousSnapshotId: null,
              };
            try {
              // The data root is scoped to this call, never registered
              // process-wide, so other modules keep their own (CAN-9910).
              const { previousSnapshotId } = await runWithMemoryDataDir(
                options.dataRoot,
                () =>
                  write(target, botGateGeneration, ownsScope, () =>
                    restoreLocalMemorySnapshot(
                      scopeDir,
                      snapshotId,
                      assertOwned,
                      async () => {
                        // Checked under the scope's write lock: the scope must
                        // still be this device's own folder (a first enable
                        // can make it a synced replica after the desktop
                        // chose this writer) and at the revision the caller
                        // sent, or nothing is restored.
                        assertOwned();
                        const currentRevision = memoryReplacementRevision(
                          await listMemoryReplacementFiles(
                            scopeDir,
                            options.dataRoot,
                          ),
                        );
                        if (currentRevision !== expectedRevision) {
                          throw new LocalMemoryRestoreError('scope-changed');
                        }
                      },
                    ),
                  ),
              );
              // A replica's restored documents are a manual edit against
              // the base they were restored on; its engine syncs it soon.
              if (replica !== null)
                replicas?.replicaHooks.noteChanged(replica.dir);
              return {
                status: 'restored' as const,
                reason: null,
                previousSnapshotId,
              };
            } catch (caught) {
              // A user or project scope that moved mid-restore is a changed
              // scope, not a Bot refusal.
              const error =
                target.scope !== 'bot' &&
                caught instanceof LocalMemoryWriteAdmissionError
                  ? new LocalMemoryRestoreError('scope-changed')
                  : caught;
              const wrapped = wrapRestoreError(error);
              if (failedBeforeWrite(error)) unwritten.add(wrapped);
              throw wrapped;
            } finally {
              endLocalMemoryConsolidationRun(scopeDir);
            }
          });
          if (target.scope !== 'bot') return outcome;
          // Per caller, at reply time: a refusal here is not cached, so a
          // same-key retry by an admitted caller gets the committed receipt.
          try {
            return await outcome;
          } finally {
            await admitBot(target.botId, botGateGeneration, context);
          }
        },
      },
      streams: {},
    },
  });
}
