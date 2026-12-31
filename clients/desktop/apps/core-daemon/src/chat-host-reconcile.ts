import { createHash } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_CHAT_TURN_RUN_KIND,
  type InterruptedChatRecorder,
  type InterruptedChatTurn,
} from '@canopy/core-runtime/node/agent/turns';
import { withInterruptedTurn } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import { buildPersistedTurnSettlement } from '@canopy/core-runtime/node/chat/state/lib/persisted-chat-settle';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';

/**
 * The daemon chat host's quit record and start reconciliation (CAN-9199
 * B2-A, the `interruptions` and `reconciliation: 'on_start'` seams).
 *
 * Both write only daemon-owned `chat_storage_v2`, never Electron's
 * `usage_limited_chats` (Batch 3, CAN-4707): a quit marks each turn it
 * interrupted in its chat's `interruptedTurns`, and the next start settles
 * each chat a turn left running, as Electron main's restart cleanup does,
 * with `buildPersistedTurnSettlement`. A turn the quit marked stays
 * interrupted even when its answer was saved: the app saw it live.
 *
 * Neither runs unless `chat_storage_v2` and `chat_storage_manifests` admit
 * the daemon. The recorder then rejects, so a quit takes the `abandon` path
 * and leaves each running marker for the next start, as before.
 */

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;

const CHAT_NAMESPACES = ['chat_storage_v2', 'chat_storage_manifests'] as const;

/** Statuses of a turn a running process owned; a restart settles them. */
const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

/** How many recent turn runs the start scan reads from the ledger. */
export const DAEMON_CHAT_RECONCILE_RUN_LIMIT = 256;

const MUTATION_SOURCE = 'automation' as const;

function daemonWritesChats(ownership: readonly StorageOwnershipRow[]): boolean {
  return CHAT_NAMESPACES.every(
    (namespace) => evaluateStorageWrite(namespace, 'daemon', ownership).allowed,
  );
}

function scopeKeyOf(scope: ScopeKey): string {
  return JSON.stringify([scope.projectId, scope.worktreeId]);
}

/**
 * A lifecycle write's identity within its scope: the revision it was built
 * from and what it settles. A retry of the same write reuses it; a later
 * cycle (a new revision, other turns) never does.
 */
function cycleKey(state: ChatState, parts: readonly string[]): string {
  return `${state.tabsFile.revision ?? 0}:${createHash('sha256')
    .update(JSON.stringify([...parts].sort()))
    .digest('hex')
    .slice(0, 16)}`;
}

/**
 * The quit's recorder over the chat repository: one transaction per scope
 * marks each interrupted turn in its chat's `interruptedTurns`.
 */
export function createDaemonInterruptedChatRecorder(options: {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly ownership: readonly StorageOwnershipRow[];
}): InterruptedChatRecorder {
  return {
    record: async (turns: readonly InterruptedChatTurn[]): Promise<void> => {
      const repository = options.getRepository();
      if (!repository || !daemonWritesChats(options.ownership))
        throw new CanopyOperationError({
          kind: 'unavailable',
          message:
            'The daemon does not write chat storage, so the interrupted chats were not recorded.',
          retry: { kind: 'never' },
        });
      const byScope = new Map<
        string,
        { scope: ScopeKey; turns: InterruptedChatTurn[] }
      >();
      for (const turn of turns) {
        const scope = {
          projectId: turn.scope.workspaceId,
          worktreeId: turn.scope.worktreeId,
        };
        const entry = byScope.get(scopeKeyOf(scope)) ?? { scope, turns: [] };
        entry.turns.push(turn);
        byScope.set(scopeKeyOf(scope), entry);
      }
      for (const { scope, turns: scoped } of byScope.values()) {
        const chatIds = [...new Set(scoped.map((turn) => turn.scope.chatId))];
        const state = await repository.getState(scope, { chatIds });
        const mutations = chatIds.flatMap((chatId) => {
          const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
          if (!tab) return [];
          let interruptedTurns = tab.interruptedTurns;
          for (const turn of scoped)
            if (turn.scope.chatId === chatId)
              interruptedTurns = withInterruptedTurn(
                interruptedTurns,
                turn.interruptedUserMessageId,
              );
          return [
            {
              type: 'tab.metadata_patched' as const,
              tabId: chatId,
              patch: { interruptedTurns },
            },
          ];
        });
        if (mutations.length > 0)
          await repository.transact(scope, mutations, {
            source: MUTATION_SOURCE,
            // The backend skips a mutation id it already applied, so the id
            // names this write: the revision it read and the turns it records.
            mutationId: `daemon-quit-record:${scope.projectId}:${scope.worktreeId}:${cycleKey(
              state,
              scoped.map(
                (turn) =>
                  `${turn.scope.chatId}/${turn.interruptedUserMessageId}`,
              ),
            )}`,
          });
      }
    },
  };
}

/**
 * Settles every chat in `scope` a turn left running. Returns how many chats
 * it settled; changes nothing in a scope with none.
 */
export async function reconcileDaemonChatScope(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  now: number,
): Promise<number> {
  // Runtimes first; then only the cut-off chats' transcripts.
  const index: ChatState = await repository.getState(scope, { chatIds: [] });
  const running = Object.entries(index.runtimeByChatId)
    .filter(([, runtime]) => runtime && RUNNING_STATUSES.has(runtime.status))
    .map(([chatId]) => chatId);
  if (running.length === 0) return 0;
  const state: ChatState = await repository.getState(scope, {
    chatIds: running,
    fullTranscript: true,
  });
  const mutations = [];
  let settled = 0;
  for (const chatId of running) {
    const runtime = state.runtimeByChatId[chatId];
    if (!runtime || !RUNNING_STATUSES.has(runtime.status)) continue;
    const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab || tab.kind === 'file') continue;
    const settlement = await buildPersistedTurnSettlement(
      chatId,
      tab.messages,
      runtime,
      now,
      runtime.queuedMessageIds,
      tab,
      {
        pendingQuestion: (state.tabsFile.pendingQuestions ?? []).some(
          (question) =>
            question.chatId === chatId && question.delivery !== 'async',
        ),
        // The daemon cannot see Electron's managed terminals: a fact it
        // cannot establish is reported present, so the turn stays resumable.
        terminalActive: true,
        hasShutdownRecord: (userMessageId) =>
          Promise.resolve(tab.interruptedTurns?.[userMessageId] !== undefined),
      },
    );
    mutations.push(...settlement.mutations);
    settled += 1;
  }
  if (mutations.length > 0)
    await repository.transact(scope, mutations, {
      source: MUTATION_SOURCE,
      mutationId: `daemon-start-reconcile:${scope.projectId}:${scope.worktreeId}:${cycleKey(
        state,
        running,
      )}`,
    });
  return settled;
}

/**
 * The scopes of chat turn runs this daemon's ledger found running or queued
 * when it last restarted: where a turn may have been cut off.
 */
export async function scopesOfInterruptedChatTurns(
  operations: Pick<OperationServicePort, 'list' | 'statusBeforeRestart'>,
): Promise<ScopeKey[]> {
  const page = await operations.list({
    kinds: [CORE_CHAT_TURN_RUN_KIND],
    limit: DAEMON_CHAT_RECONCILE_RUN_LIMIT,
  });
  const scopes = new Map<string, ScopeKey>();
  for (const record of page.items) {
    const workspaceId = record.scope?.workspaceId;
    const worktreeId = record.scope?.worktreeId;
    if (workspaceId === undefined || worktreeId === undefined) continue;
    const before = await operations.statusBeforeRestart(record.operationId);
    if (before !== 'running' && before !== 'queued') continue;
    const scope = { projectId: workspaceId, worktreeId };
    scopes.set(scopeKeyOf(scope), scope);
  }
  return [...scopes.values()];
}

/**
 * The start reconciliation: settles every scope an interrupted turn run
 * names. A scope that fails is reported and left for the next start; the
 * host still composes.
 */
export async function reconcileDaemonChatHostOnStart(options: {
  readonly repository: ChatStateV2Repository;
  readonly operations: Pick<
    OperationServicePort,
    'list' | 'statusBeforeRestart'
  >;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly now: () => number;
  readonly onError?: (error: unknown, context: string) => void;
}): Promise<number> {
  if (!daemonWritesChats(options.ownership)) return 0;
  let settled = 0;
  for (const scope of await scopesOfInterruptedChatTurns(options.operations)) {
    try {
      settled += await reconcileDaemonChatScope(
        options.repository,
        scope,
        options.now(),
      );
    } catch (error) {
      options.onError?.(error, 'chat host start reconciliation');
    }
  }
  return settled;
}
