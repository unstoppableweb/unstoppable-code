import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CanopyHandlerContext, RuntimeModule } from '@canopy/core-runtime';
import {
  createDaemonLocalMemoryPolicy,
  type MemoryScopeWatchRegistry,
} from '@canopy/core-runtime/node/memory';
import {
  CORE_MEMORY_CHATS_LEARN_OPERATIONS,
  CORE_MEMORY_CHATS_LEARN_OWNER_GRANTS,
  DEFAULT_CHAT_LEARNING_FACTS_DEADLINE_MS,
  createCoreMemoryChatsLearnModule,
  readChatLearningPreferences,
  type ChatLearningCoordinator,
  type ChatLearningEvidenceOutcome,
  type ChatLearningFactsOutcome,
  type ChatLearningHostState,
  type ChatLearningTargetScope,
} from '@canopy/core-runtime/node/memory/transcript-learning';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import type { CoreWorkspaceReadsLoader } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import { runWithMemoryDataDir } from '@canopy/memory-store/bot-memory-paths';
import { withMemoryWriteLock } from '@canopy/memory-store/edit-coordination';
import {
  assertMemoryPathContained,
  MemoryPathNotContainedError,
  readMemoryText,
  writeMemoryFileAtomically,
} from '@canopy/memory-store/memory-files';
import {
  LocalMemoryScopeLockCancelledError,
  LocalMemoryScopeLockLostError,
  LocalMemoryScopeLockTimeoutError,
} from '@canopy/memory-store/scope-lock';
import { LocalMemoryScopeReadOnlyError } from '@canopy/memory-store/scope-manifest';
import { savePreparedInboxNote } from '@canopy/memory-store/store';
import { renderGroundedChatNotes } from '@canopy/memory-store/transcript-learning';
import { flushPendingUsage, seedEntry } from '@canopy/memory-store/usage';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type WorkerPipelineOwnerAction,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { daemonPrincipalFor } from './bundled-graph';
import { workspaceListedBy } from './memory-maintenance-reads';

export {
  CORE_MEMORY_CHATS_LEARN_OPERATIONS,
  CORE_MEMORY_CHATS_LEARN_OWNER_GRANTS,
  DEFAULT_CHAT_LEARNING_FACTS_DEADLINE_MS,
};

const MEMORY_OWNER_SCOPE = 'core:memory';
const DEFAULT_HOST_STATE_DEADLINE_MS = 10_000;
const DEFAULT_EVIDENCE_DEADLINE_MS = 15_000;
const DEFAULT_FACTS_DEADLINE_MS = DEFAULT_CHAT_LEARNING_FACTS_DEADLINE_MS;

export interface DaemonMemoryChatsLearnOptions {
  /** The data root Electron main keeps its device-local memory under. */
  readonly dataRoot: string;
  /**
   * Whether the project is one the daemon's own read-only workspace reads list.
   * Absent, workspace learning targets are refused `capability_unavailable`.
   */
  readonly workspaceKnown?: (
    workspaceId: string,
    context: CanopyHandlerContext,
  ) => Promise<boolean>;
  /**
   * Owner host-request channel (`worker.pipeline.hostRequests`, scope
   * `core:memory`) used to query Electron-hosted gate/idle/account state,
   * transcript extraction, and structured helper execution.
   */
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  /** Optional watch registry notified when learning publishes new notes. */
  readonly watchRegistry?: MemoryScopeWatchRegistry;
  /**
   * Whether the scope is still this device's own and not a synced replica,
   * from the daemon's live replica registry. Asked under the scope's write
   * lock right before a note is published; false publishes nothing.
   */
  readonly canWriteDeviceLocal?: (scope: ChatLearningTargetScope) => boolean;
  /** Optional clock override for deterministic interval/budget testing. */
  readonly now?: () => number;
  /** Optional deadline overrides (milliseconds) for owner host requests. */
  readonly hostStateDeadlineMs?: number;
  readonly evidenceDeadlineMs?: number;
  readonly factsDeadlineMs?: number;
  /** Receives the learning coordinator the background scheduler reuses (O6). */
  readonly onCoordinator?: (coordinator: ChatLearningCoordinator) => void;
}

function scopeDirFor(dataRoot: string, scope: ChatLearningTargetScope): string {
  if (scope.scope === 'user') return join(dataRoot, 'memory');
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

export function canRaiseOwner(
  owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'> | undefined,
  action: keyof typeof WORKER_PIPELINE_OWNER_SERVED_REVISIONS &
    WorkerPipelineOwnerAction,
): owner is Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'> {
  return (
    owner !== undefined &&
    owner.ownerSubscribed() &&
    owner.broker.servesOwner(
      action,
      WORKER_PIPELINE_OWNER_SERVED_REVISIONS[action],
    )
  );
}

export async function raiseMemoryOwner(
  owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>,
  request: WorkerPipelineOwnerRequest,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<WorkerPipelineOwnerResult | null> {
  try {
    const settlement = await owner.broker.raiseOwner(
      {
        requestId: randomUUID(),
        executionId: MEMORY_OWNER_SCOPE,
        jobId: '_run',
        stepId: '_run',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        request,
      },
      AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]),
    );
    if (settlement.result.status !== 'owner') return null;
    return settlement.result.value;
  } catch (error) {
    if (error instanceof PipelineHostUnavailableError) return null;
    if (signal.aborted) return null;
    return null;
  }
}

const FAIL_CLOSED_HOST_STATE: ChatLearningHostState = {
  flagEnabled: false,
  chatsIdle: false,
  accountBound: false,
  accountId: null,
};

/**
 * Composes `core.memory.chats.learn` on `core-daemon` (CAN-9910 M2c).
 * Holds the cross-process memory write lock for `chat-learning-state.json`,
 * `memory-learning-budget/budget.json`, and inbox note publication, while
 * calling back to Electron main via `worker.pipeline.hostRequests`
 * (`core:memory`) for the feature flag, idle state, transcript preview, and
 * structured helper LLM execution.
 */
export function createDaemonMemoryChatsLearnModule(
  options: DaemonMemoryChatsLearnOptions,
): RuntimeModule {
  const hostStateDeadlineMs =
    options.hostStateDeadlineMs ?? DEFAULT_HOST_STATE_DEADLINE_MS;
  const evidenceDeadlineMs =
    options.evidenceDeadlineMs ?? DEFAULT_EVIDENCE_DEADLINE_MS;
  const factsDeadlineMs = options.factsDeadlineMs ?? DEFAULT_FACTS_DEADLINE_MS;

  const policy = createDaemonLocalMemoryPolicy({
    dataRoot: options.dataRoot,
    isBotsEnabled: () => false,
  });

  const withDataRoot = <T>(fn: () => Promise<T>): Promise<T> =>
    runWithMemoryDataDir(options.dataRoot, fn);

  const resolveDir = (scope: ChatLearningTargetScope): string =>
    scopeDirFor(options.dataRoot, scope);

  return createCoreMemoryChatsLearnModule({
    isOwnerCaller: (context) => daemonPrincipalFor(context) === 'owning-core',
    isLocalMemoryEnabled: async () =>
      (await readChatLearningPreferences(options.dataRoot)).localMemoryEnabled,
    ...(options.workspaceKnown !== undefined
      ? { workspaceKnown: options.workspaceKnown }
      : {}),
    assertWorkspaceContained: (workspaceId) => {
      resolveDir({ scope: 'workspace', workspaceId });
    },
    isReadOnlyError: (error) => error instanceof LocalMemoryScopeReadOnlyError,
    isLockError: (error) =>
      error instanceof LocalMemoryScopeLockTimeoutError ||
      error instanceof LocalMemoryScopeLockLostError ||
      error instanceof LocalMemoryScopeLockCancelledError,
    isPathNotContainedError: (error) =>
      error instanceof MemoryPathNotContainedError,
    ...(options.onCoordinator !== undefined
      ? { onCoordinator: options.onCoordinator }
      : {}),
    onStop: () => withDataRoot(() => flushPendingUsage()),
    ports: {
      budgetDataRoot: options.dataRoot,
      ...(options.now !== undefined ? { now: options.now } : {}),
      storage: {
        withMemoryWriteLock: (dir, write) =>
          withDataRoot(() => withMemoryWriteLock(dir, write)),
        assertMemoryPathContained: (root, filePath) =>
          withDataRoot(() => assertMemoryPathContained(root, filePath)),
        readMemoryText: (filePath, root) =>
          withDataRoot(() => readMemoryText(filePath, root)),
        writeMemoryFileAtomically: (root, filePath, content) =>
          withDataRoot(() =>
            writeMemoryFileAtomically(root, filePath, content),
          ),
      },
      resolveScopeBinding: (scope) => ({
        dir: resolveDir(scope),
        signedInAccountId: null,
      }),
      isLearningPreferenceEnabled: async () => {
        const prefs = await readChatLearningPreferences(options.dataRoot);
        return prefs.localMemoryEnabled && prefs.localMemoryLearnFromChats;
      },
      resolveLocalMemoryPolicy: (location) => policy.policy(location),
      readHostState: async (signal): Promise<ChatLearningHostState> => {
        if (
          !canRaiseOwner(options.owner, 'owner.memory.chatsLearn.hostState')
        ) {
          return FAIL_CLOSED_HOST_STATE;
        }
        const answer = await raiseMemoryOwner(
          options.owner,
          { action: 'owner.memory.chatsLearn.hostState' },
          hostStateDeadlineMs,
          signal,
        );
        if (!answer || answer.kind !== 'memory.chatsLearn.hostState') {
          return FAIL_CLOSED_HOST_STATE;
        }
        return {
          flagEnabled: answer.flagEnabled,
          chatsIdle: answer.chatsIdle,
          accountBound: answer.accountBound,
          accountId: answer.accountId,
        };
      },
      checkModel: async (input, signal): Promise<boolean> => {
        if (
          !canRaiseOwner(options.owner, 'owner.memory.chatsLearn.checkModel')
        ) {
          return false;
        }
        const answer = await raiseMemoryOwner(
          options.owner,
          {
            action: 'owner.memory.chatsLearn.checkModel',
            ...(input.workspaceId !== undefined
              ? { workspaceId: input.workspaceId }
              : {}),
            workOwner: input.workOwner,
          },
          hostStateDeadlineMs,
          signal,
        );
        return (
          answer !== null &&
          answer.kind === 'memory.chatsLearn.checkModel' &&
          answer.admitted
        );
      },
      extractEvidence: async (
        input,
        signal,
      ): Promise<ChatLearningEvidenceOutcome> => {
        if (
          !canRaiseOwner(
            options.owner,
            'owner.memory.chatsLearn.extractEvidence',
          )
        ) {
          return { status: 'unavailable' };
        }
        const answer = await raiseMemoryOwner(
          options.owner,
          {
            action: 'owner.memory.chatsLearn.extractEvidence',
            projectId: input.projectId,
            worktreeId: input.worktreeId,
            chatId: input.chatId,
            allowedUserMessageIds: input.allowedUserMessageIds,
          },
          evidenceDeadlineMs,
          signal,
        );
        if (!answer || answer.kind !== 'memory.chatsLearn.extractEvidence') {
          return { status: 'unavailable' };
        }
        if (answer.status === 'unknown_chat') {
          return { status: 'unknown_chat' };
        }
        if (
          answer.status === 'ok' &&
          answer.evidence !== undefined &&
          answer.prompt !== undefined
        ) {
          return {
            status: 'ok',
            evidence: answer.evidence,
            prompt: answer.prompt,
          };
        }
        return { status: 'unavailable' };
      },
      extractFacts: async (
        input,
        signal,
      ): Promise<ChatLearningFactsOutcome> => {
        if (
          !canRaiseOwner(options.owner, 'owner.memory.chatsLearn.extractFacts')
        ) {
          return { status: 'cancelled' };
        }
        const answer = await raiseMemoryOwner(
          options.owner,
          {
            action: 'owner.memory.chatsLearn.extractFacts',
            scope:
              input.scope.scope === 'workspace'
                ? {
                    memory: 'workspace',
                    workspaceId: input.scope.workspaceId,
                  }
                : { memory: 'user' },
            workOwner: input.workOwner,
            auditContext: input.auditContext,
            prompt: input.prompt,
          },
          factsDeadlineMs,
          signal,
        );
        if (!answer || answer.kind !== 'memory.chatsLearn.extractFacts') {
          return { status: 'cancelled' };
        }
        if (answer.status === 'ok' && answer.extraction !== undefined) {
          return { status: 'ok', extraction: answer.extraction };
        }
        if (answer.status === 'skipped_no_billing') {
          return { status: 'skipped_no_billing' };
        }
        if (answer.status === 'cancelled') {
          return { status: 'cancelled' };
        }
        return {
          status: 'failed',
          message: answer.message ?? 'Chat learning extraction failed.',
        };
      },
      renderNotes: (input, signal) =>
        Promise.resolve(
          renderGroundedChatNotes({
            evidence: input.evidence,
            extraction: input.extraction,
            source: input.source,
            ...(input.origin ? { origin: input.origin } : {}),
            shouldContinue: () => !signal.aborted,
          }),
        ),
      savePreparedNote: (scope, note, maySave) =>
        withDataRoot(async () => {
          const dir = resolveDir(scope);
          // The desktop chose this writer from its projection, which can
          // still name the old folder after first enable registered the
          // replica; the live registry decides under the lock.
          return savePreparedInboxNote(
            () => ({ dir, location: 'device-local', signedInAccountId: null }),
            note,
            async () =>
              (await maySave()) &&
              (options.canWriteDeviceLocal?.(scope) ?? true),
          );
        }),
      seedUsage: (scope, fileKey) =>
        withDataRoot(async () => {
          const dir = resolveDir(scope);
          await seedEntry(dir, fileKey);
        }),
      onNotesPublished: (scope) => {
        options.watchRegistry?.notifyChanged(scope);
      },
    },
  });
}

export interface DaemonMemoryChatsLearnForDaemonOptions {
  readonly dataRoot: string;
  readonly loader?: CoreWorkspaceReadsLoader;
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly watchRegistry?: MemoryScopeWatchRegistry;
  readonly canWriteDeviceLocal?: DaemonMemoryChatsLearnOptions['canWriteDeviceLocal'];
  readonly onCoordinator?: DaemonMemoryChatsLearnOptions['onCoordinator'];
}

/** `core.memory.chats.learn` composed for `core-daemon` (CAN-9910 M2c). */
export function createDaemonMemoryChatsLearnModuleForDaemon(
  options: DaemonMemoryChatsLearnForDaemonOptions,
): RuntimeModule {
  return createDaemonMemoryChatsLearnModule({
    dataRoot: options.dataRoot,
    ...(options.loader !== undefined
      ? { workspaceKnown: workspaceListedBy(options.loader) }
      : {}),
    ...(options.owner !== undefined ? { owner: options.owner } : {}),
    ...(options.watchRegistry !== undefined
      ? { watchRegistry: options.watchRegistry }
      : {}),
    ...(options.canWriteDeviceLocal !== undefined
      ? { canWriteDeviceLocal: options.canWriteDeviceLocal }
      : {}),
    ...(options.onCoordinator !== undefined
      ? { onCoordinator: options.onCoordinator }
      : {}),
  });
}
