import { runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  initialChatTurnState,
  serializeChatTurnState,
  type PersistedChatTurnState,
} from '@canopy/agent-transcript/turn';
import {
  isChatTurnRun,
  newestChatTurnRun,
  type ChatTurnLaunchAttemptRecord,
} from '../lib/chat-turn-launch-attempts';
import {
  BACKGROUND_WORK_CHAT_REFUSAL,
  chatCloseBlockReason,
} from '@canopy/core-runtime/node/agent/session';
import { launchedTurnEnd } from '@canopy/core-runtime/node/chat/reply-wait';
import type {
  ChatCommandRequest,
  ChatCommandResult,
  ChatStateSnapshot,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  electronDaemonChatLifecycleWrites,
  type DaemonChatLifecycleWrites,
} from '../canopy-runtime/daemon-chat-lifecycle-route';
import { typedChatDaemonError } from '../canopy-runtime/daemon-chat-session';
import type { DaemonChatScope } from '../canopy-runtime/daemon-chat-commits';
import {
  ACTIVE_WORK_CLOSE_REFUSAL,
  WAITING_MESSAGE_CLOSE_REFUSAL,
  daemonChatRefusal,
  isConnectionOverload,
  refusalHasReason,
} from '../canopy-runtime/daemon-chat-refusal';
import {
  DaemonChatWorkUnavailableError,
  readDaemonChatArchiveWork,
  type DaemonChatArchiveWork,
} from '../canopy-runtime/daemon-chat-work';
import {
  readCommittedChatTurns,
  type CommittedChatScope,
  type CommittedChatTurns,
} from '../lib/committed-chat-scope';
import { onShownChatsChanged } from '../ipc/chat-interest-registry';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import {
  installChatAutoArchiver,
  type ChatAutoArchiveHost,
  type ChatAutoArchiveRead,
  type MarkedTurnEnd,
} from './chat-auto-archive';
import {
  createChatScopeChecks,
  type ChatScope as ScopeKey,
  type ChatScopeCheckResult,
} from './chat-scope-checks';
import type { ChatTurnStateScope } from './chat-turn-state-handoff';
import { onDaemonChatScopeChanged } from './daemon-chat-turn-ends';
import {
  isDaemonChatWatched,
  isDaemonChatWatcherSourceRunning,
} from './daemon-chat-watcher-source';
import { isSplitLocked } from './split-lock-service';

export interface DaemonChatAutoArchiveDeps {
  readonly onScreen: ChatAutoArchiveHost['onScreen'];
  readonly committed?: (scope: ScopeKey) => Promise<CommittedChatTurns | null>;
  readonly work?: (scope: ScopeKey) => Promise<DaemonChatArchiveWork | null>;
  readonly writes?: DaemonChatLifecycleWrites;
  readonly closeBlocked?: ChatAutoArchiveHost['closeBlocked'];
  readonly locked?: ChatAutoArchiveHost['locked'];
  readonly awaitsWatcher?: ChatAutoArchiveHost['awaitsWatcher'];
  readonly warn?: ChatAutoArchiveHost['warn'];
  readonly retryDelayMs?: (tries: number) => number;
  readonly minIntervalMs?: number;
}

export interface DaemonChatAutoArchiver {
  readonly noteScope: (
    scope: DaemonChatScope,
    state: CommittedChatScope,
  ) => void;
  stop(): void;
}

const RETRY_MS = 2_000;
const RETRY_MAX_MS = 5 * 60_000;
const MIN_INTERVAL_MS = 1_000;

const WORK_REFUSALS: ReadonlySet<string | undefined> = new Set([
  BACKGROUND_WORK_CHAT_REFUSAL,
  ACTIVE_WORK_CLOSE_REFUSAL,
  WAITING_MESSAGE_CLOSE_REFUSAL,
]);

const keyOf = ({ projectId, worktreeId }: ScopeKey): string =>
  JSON.stringify([projectId, worktreeId]);

function withoutWithdrawnLaunches(
  state: CommittedChatTurns,
): CommittedChatTurns {
  const failedToSend = (chatId: string, messageId: string): boolean =>
    state.tabsFile.tabs.find(({ id }) => id === chatId)?.unacceptedTurnEnds?.[
      messageId
    ] === 'failed';
  return {
    ...state,
    launchAttempts: state.launchAttempts.filter(
      ({ chatId, messageId, queueEntryId, state: at, stopRequestId }) =>
        queueEntryId === undefined ||
        (at !== 'parked' &&
          (at !== 'stopped' || stopRequestId === undefined)) ||
        state.runtimeByChatId[chatId]?.queuedMessageIds.includes(
          queueEntryId,
        ) === true ||
        failedToSend(chatId, messageId),
    ),
  };
}

function newestLaunch(
  state: CommittedChatTurns,
  chatId: string,
): ChatTurnLaunchAttemptRecord | undefined {
  let newest: ChatTurnLaunchAttemptRecord | undefined;
  for (const attempt of state.launchAttempts)
    if (
      attempt.chatId === chatId &&
      (!newest || attempt.admissionGeneration > newest.admissionGeneration)
    )
      newest = attempt;
  return newest;
}

function hasOpenLaunch(state: CommittedChatTurns, chatId: string): boolean {
  const newest = newestLaunch(state, chatId);
  return (
    newest?.state === 'admitted' ||
    newestChatTurnRun(state.launchAttempts, chatId)?.state === 'accepted' ||
    state.launchAttempts.some(
      (attempt) =>
        attempt.chatId === chatId &&
        (attempt.state === 'claimed' ||
          (attempt.state === 'parked' &&
            !state.launchAttempts.some(
              (other) =>
                other.chatId === chatId &&
                other.messageId === attempt.messageId &&
                other.admissionGeneration > attempt.admissionGeneration,
            ))),
    )
  );
}

function turnStateOf(
  state: CommittedChatTurns,
  chatId: string,
): PersistedChatTurnState | undefined {
  const stored = state.runtimeByChatId[chatId]?.turn;
  const newest = newestLaunch(state, chatId);
  const launch =
    newest && isChatTurnRun(newest)
      ? newestChatTurnRun(state.launchAttempts, chatId)
      : undefined;
  if (
    launch?.state !== 'ended' ||
    launch.claim === undefined ||
    stored?.current !== undefined ||
    (stored?.lastEnded !== undefined &&
      (stored.lastEnded.id === launch.claim.turnRunId ||
        stored.lastEnded.userMessageId === undefined))
  )
    return stored;
  const outcome =
    launch.outcome === 'completed' && launch.transcriptIncomplete
      ? 'failed'
      : launch.outcome;
  return {
    ...(stored ?? serializeChatTurnState(initialChatTurnState())),
    lastEnded: {
      id: launch.claim.turnRunId,
      origin: 'user',
      userMessageId: launch.messageId,
      startedAtMs: 0,
      pauses: [],
      ...(outcome === undefined || outcome === 'interrupted'
        ? {}
        : { outcome }),
    },
  };
}

function markedTurnEnd(
  state: CommittedChatTurns,
  tab: PersistedChatTab,
): MarkedTurnEnd | undefined {
  const turnId = tab.autoArchiveTurnId;
  if (turnId === undefined) return undefined;
  const lastEnded = turnStateOf(state, tab.id)?.lastEnded;
  if (lastEnded?.id !== turnId) return undefined;
  const launch = state.launchAttempts.find(
    ({ chatId, claim }) => chatId === tab.id && claim?.turnRunId === turnId,
  );
  const messageId = launch?.messageId ?? lastEnded.userMessageId;
  const saved =
    launch?.wake || messageId === undefined
      ? undefined
      : launchedTurnEnd(state, tab, messageId)?.outcome;
  const ends = [lastEnded.outcome, launch?.outcome, saved];
  if (
    launch?.transcriptIncomplete ||
    ends.includes('failed') ||
    ends.includes('cancelled')
  )
    return 'not completed';
  const proof = launch?.wake
    ? [launch.outcome]
    : [saved, (launch ?? lastEnded).outcome];
  return proof.every((outcome) => outcome === 'completed')
    ? 'completed'
    : undefined;
}

function snapshotOf(
  { projectId, worktreeId }: ScopeKey,
  state: CommittedChatTurns,
): ChatStateSnapshot {
  return {
    schemaVersion: 1,
    projectId,
    worktreeId,
    revision: state.revision,
    tabsFile: state.tabsFile,
    archives: [],
    runtimeByChatId: Object.fromEntries(
      Object.entries(state.runtimeByChatId).map(([chatId, runtime]) => {
        const turn = turnStateOf(state, chatId);
        return [chatId, turn === undefined ? runtime : { ...runtime, turn }];
      }),
    ),
    queue: [],
  };
}

function markedChats({ tabsFile }: CommittedChatScope): string[] {
  return tabsFile.tabs.flatMap((tab) =>
    tab.autoArchive === true &&
    tab.autoArchiveTurnId !== undefined &&
    tab.kind !== 'file'
      ? [tab.id]
      : [],
  );
}

async function archiveOnDaemon(
  request: ChatCommandRequest,
  writes: DaemonChatLifecycleWrites,
  beforeSend?: () => void,
): Promise<ChatCommandResult> {
  const { command, commandId, projectId, worktreeId } = request;
  if (command.type !== 'chat.archive_tab')
    throw new Error('The auto-archiver only archives chats');
  const { tabId, unread, keepSession } = command;
  let answer: { readonly error: unknown } | undefined;
  try {
    return await runAgentHostWrite({
      operation: 'core.chat.archive',
      daemon: (attempt) =>
        writes
          .write(
            {
              operation: 'core.chat.archive',
              params: {
                projectId,
                worktreeId,
                commandId,
                expectedRevision: request.expectedRevision,
                action: {
                  type: 'chat.archive_tab',
                  tabId,
                  ...(unread === undefined ? {} : { unread }),
                  ...(keepSession === undefined ? {} : { keepSession }),
                },
                _meta: { idempotencyKey: commandId },
              },
            },
            {
              markReached: attempt.markReached,
              markDispatched: () => {
                beforeSend?.();
                attempt.markDispatched();
              },
            },
            undefined,
            { idempotencyKey: commandId },
          )
          .catch((error: unknown) => {
            answer = { error };
            throw error;
          }),
    });
  } catch (error) {
    throw typedChatDaemonError(answer ? answer.error : error);
  }
}

type CheckFailure = 'overload' | 'late answer' | 'other';

const stillRunningOf = (error: unknown): Promise<void> | undefined =>
  error instanceof DaemonChatWorkUnavailableError
    ? error.stillRunning
    : undefined;

const failureBehind = (error: unknown): unknown =>
  error instanceof DaemonChatWorkUnavailableError ? error.failure : error;

function checkFailureOf(error: unknown): CheckFailure {
  const failure = failureBehind(error);
  const refusal = daemonChatRefusal(failure);
  if (refusal && isConnectionOverload(refusal)) return 'overload';
  const cause =
    failure instanceof CanopyOperationError ? failure.runtimeCause : failure;
  return stillRunningOf(error) !== undefined ||
    cause instanceof CanopyOutcomeUnknownError ||
    refusal?.kind === 'deadline_exceeded' ||
    (refusal && refusalHasReason(refusal, 'close_hooks_unavailable'))
    ? 'late answer'
    : 'other';
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

async function activeWatcherNotifies(
  target: ChatTurnStateScope,
): Promise<boolean> {
  if (isDaemonChatWatched(target)) return true;
  const { getAppAdvisorWatcherService } =
    await import('../app-advisor/watchers');
  const service = getAppAdvisorWatcherService();
  if (
    !isDaemonChatWatcherSourceRunning() &&
    (await service.awaitsDaemonChat(target))
  )
    return true;
  const watchers = await service.list(target, 'autoArchive');
  return watchers.some(
    ({ status }) => status === 'active' || status === 'firing',
  );
}

function splitLocked({ projectId, worktreeId }: ScopeKey): boolean {
  const resolved = resolveWorktreeTargetIds(projectId, worktreeId);
  return resolved
    ? isSplitLocked(resolved.projectId, resolved.worktreeId)
    : false;
}

export function installDaemonChatAutoArchiver(
  deps: DaemonChatAutoArchiveDeps,
): DaemonChatAutoArchiver {
  const committed = deps.committed ?? readCommittedChatTurns;
  const readWork = deps.work ?? readDaemonChatArchiveWork;
  const writes = deps.writes ?? electronDaemonChatLifecycleWrites;
  const retryDelayMs =
    deps.retryDelayMs ??
    ((tries: number): number =>
      Math.min(RETRY_MS * 3 ** Math.min(tries, 6), RETRY_MAX_MS));

  const warn =
    deps.warn ??
    ((message: string, details: Record<string, unknown>): void =>
      logMainProcessWarn(`[auto-archive] ${message}`, details));

  const lateReads = new Map<string, Promise<void>>();
  let stopped = false;

  const readBusyChats = async (
    scope: ScopeKey,
  ): Promise<ReadonlySet<string>> => {
    const key = keyOf(scope);
    const earlier = lateReads.get(key);
    if (earlier)
      throw new DaemonChatWorkUnavailableError(
        new Error('An earlier read of the running chats has not ended.'),
        earlier,
      );
    try {
      const work = await readWork(scope);
      if (!work) throw new Error('core-daemon does not host chats');
      return new Set([
        ...work.runningChatIds,
        ...work.queuedChatIds,
        ...(work.keptChatIds ?? []),
      ]);
    } catch (error) {
      const late = stillRunningOf(error);
      if (late) {
        const ended = Promise.all([lateReads.get(key), late]).then(() => {
          if (lateReads.get(key) === ended) lateReads.delete(key);
        });
        lateReads.set(key, ended);
        throw new DaemonChatWorkUnavailableError(failureBehind(error), ended);
      }
      throw error;
    }
  };

  const readCommitted = async (
    scope: ScopeKey,
  ): Promise<{
    readonly chatIds: readonly string[];
    readonly read: ChatAutoArchiveRead;
  }> => {
    const saved = await committed(scope);
    if (!saved) throw new Error('The scope has no committed chats');
    const state = withoutWithdrawnLaunches(saved);
    return {
      chatIds: markedChats(state),
      read: {
        snapshot: snapshotOf(scope, state),
        busyChatIds: new Set(
          state.tabsFile.tabs.flatMap(({ id }) =>
            hasOpenLaunch(saved, id) && hasOpenLaunch(state, id) ? [id] : [],
          ),
        ),
        markedTurnEnds: new Map(
          state.tabsFile.tabs.flatMap((tab) => {
            const end = markedTurnEnd(state, tab);
            return end === undefined ? [] : [[tab.id, end] as const];
          }),
        ),
        withdrawnChatIds: new Set(
          saved.tabsFile.tabs.flatMap(({ id }) =>
            hasOpenLaunch(saved, id) && !hasOpenLaunch(state, id) ? [id] : [],
          ),
        ),
        hiddenEndChatIds: new Set(
          saved.tabsFile.tabs.flatMap(({ id }) =>
            turnStateOf(saved, id)?.lastEnded?.id ===
            turnStateOf(state, id)?.lastEnded?.id
              ? []
              : [id],
          ),
        ),
      },
    };
  };

  const archiver = installChatAutoArchiver(
    {
      read: async ({ projectId, worktreeId }) => {
        const scope = { projectId, worktreeId };
        const busyChatIds = await readBusyChats(scope);
        const { read } = await readCommitted(scope);
        return {
          ...read,
          busyChatIds: new Set([...busyChatIds, ...read.busyChatIds]),
        };
      },
      closeBlocked:
        deps.closeBlocked ??
        (({ projectId, worktreeId, chatId }): boolean =>
          chatCloseBlockReason(projectId, worktreeId, chatId) !== null),
      locked: deps.locked ?? splitLocked,
      awaitsWatcher: deps.awaitsWatcher ?? activeWatcherNotifies,
      onScreen: deps.onScreen,
      dispatch: (request, beforeSend) =>
        archiveOnDaemon(request, writes, beforeSend),
      refusedForWork: ({ outcome, reason }) =>
        outcome === 'rejected' && WORK_REFUSALS.has(reason),
      mayPass: (error) => checkFailureOf(error) !== 'other',
      warn,
    },
    retryDelayMs(0),
  );

  const checkFailed = (
    checked: ScopeKey | ChatTurnStateScope,
    error: unknown,
  ): CheckFailure => {
    const reason = checkFailureOf(error);
    warn('A check of the chats marked to archive failed; it runs again later', {
      ...checked,
      reason,
      error: errorText(failureBehind(error)),
    });
    return reason;
  };

  const archiveEach = async (
    scope: ScopeKey,
    chatIds: readonly string[],
    busyChatIds: ReadonlySet<string>,
  ): Promise<ChatScopeCheckResult> => {
    const held: string[] = [];
    const refused: string[] = [];
    const unfinished: string[] = [];
    let failed = false;
    for (const [index, chatId] of chatIds.entries()) {
      if (stopped) break;
      const target = { ...scope, chatId };
      try {
        const standing =
          busyChatIds.has(chatId) || (await archiver.heldInApp(target))
            ? 'held'
            : await archiver.archiveMarked(target);
        if (standing === 'held') held.push(chatId);
        if (standing === 'refused') refused.push(chatId);
      } catch (error) {
        failed = true;
        const reason = checkFailed(target, error);
        const stillRunning = stillRunningOf(error);
        if (reason === 'overload' || stillRunning)
          return {
            held,
            refused,
            unfinished: [...unfinished, ...chatIds.slice(index)],
            outcome: 'failed',
            stillRunning,
          };
        unfinished.push(chatId);
      }
    }
    return {
      held,
      refused,
      unfinished,
      outcome: failed ? 'failed' : 'answered',
    };
  };

  const check = async (
    scope: ScopeKey,
    asksFor: (chatId: string) => boolean,
  ): Promise<ChatScopeCheckResult> => {
    let unfinished: ChatScopeCheckResult['unfinished'] = 'asked';
    try {
      const { chatIds, read } = await readCommitted(scope);
      const held: string[] = [];
      const ready: string[] = [];
      for (const chatId of chatIds) {
        if (!asksFor(chatId)) continue;
        const standing = archiver.review({ ...scope, chatId }, read);
        if (standing === 'ready') ready.push(chatId);
        if (standing === 'held') held.push(chatId);
      }
      if (ready.length === 0)
        return { held, refused: [], unfinished: [], outcome: 'not asked' };
      unfinished = [...held, ...ready];
      const result = await archiveEach(
        scope,
        ready,
        await readBusyChats(scope),
      );
      return { ...result, held: [...held, ...result.held] };
    } catch (error) {
      checkFailed(scope, error);
      return {
        held: [],
        refused: [],
        unfinished,
        outcome: 'failed',
        stillRunning: stillRunningOf(error),
      };
    }
  };

  const checks = createChatScopeChecks({
    check,
    retryDelayMs,
    minIntervalMs: deps.minIntervalMs ?? MIN_INTERVAL_MS,
  });
  const followed = new Map<string, () => void>();
  const unfollowShownChats = onShownChatsChanged(() =>
    archiver.shownChatsChanged(),
  );

  return {
    noteScope: ({ workspaceId, worktreeId }, state): void => {
      if (stopped) return;
      const scope = { projectId: workspaceId, worktreeId };
      const key = keyOf(scope);
      const unfollow = followed.get(key);
      if (markedChats(state).length === 0) {
        if (!unfollow) return;
        followed.delete(key);
        unfollow();
        checks.forget(scope);
        return;
      }
      if (unfollow) return;
      followed.set(
        key,
        onDaemonChatScopeChanged(scope, () => checks.changed(scope)),
      );
    },
    stop: (): void => {
      stopped = true;
      unfollowShownChats();
      checks.stop();
      for (const unfollow of Array.from(followed.values())) unfollow();
      followed.clear();
    },
  };
}
