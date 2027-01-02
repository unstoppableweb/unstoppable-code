import {
  launchedChatInput,
  launchedTurnEnd,
  launchedTurnState,
  newestLaunchAttempt,
  resumesAfterToolSignIn,
  type LaunchedTurnEnd,
} from '@canopy/core-runtime/node/chat/reply-wait';
import { resolveTurnSuccession } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import type { ActiveChatInputProvider } from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import { isTerminalBackedInterfaceMode } from '@canopy/desktop-shared/types';
import type {
  ChatQueueUpdatedEvent,
  ChatStateSnapshot,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type { ChatLookupLimit } from '../canopy-runtime/daemon-chat-message-lookup';
import {
  readCommittedChatTurns,
  type CommittedChatTurns,
} from '../lib/committed-chat-scope';
import { logMainProcessWarn } from '../lib/main-process-logging';

export type DaemonTurnOutcome =
  | 'pending'
  | 'completed'
  | 'failed'
  | 'cancelled';

interface ScopeKey {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonTurnTarget extends ScopeKey {
  readonly chatId: string;
  readonly userMessageId: string | null;
}

export interface DaemonSettledTurn {
  readonly outcome: DaemonTurnOutcome;
  readonly userMessageId: string | null;
  readonly abandoned: boolean;
  readonly endedAt?: number;
  readonly endReason?: 'unaccepted' | 'abandoned';
  readonly acceptanceUnrecorded: boolean;
}

export interface DaemonTurnReads {
  readonly committed: (scope: ScopeKey) => Promise<CommittedChatTurns | null>;
  readonly queue: (scope: ScopeKey) => Promise<{
    readonly snapshots: readonly ChatQueueUpdatedEvent[];
    readonly runningChatIds: ReadonlySet<string>;
  }>;
  readonly transcript: (
    scope: ScopeKey,
    chatId: string,
    signal?: AbortSignal,
  ) => Promise<readonly PersistedChatMessage[]>;
}

export interface DaemonMessageReads extends Pick<DaemonTurnReads, 'committed'> {
  readonly holdsMessage: (
    scope: ScopeKey,
    chatId: string,
    messageId: string,
    limit?: ChatLookupLimit,
  ) => Promise<boolean>;
}

export const electronDaemonTurnReads: DaemonTurnReads & DaemonMessageReads = {
  committed: readCommittedChatTurns,
  queue: async ({ projectId, worktreeId }) => {
    const { readStandaloneDaemonQueue } =
      await import('./standalone-chat-service');
    const queue = await readStandaloneDaemonQueue({ projectId, worktreeId });
    if (!queue) throw new Error('The daemon serves no chat queue now');
    return queue;
  },
  transcript: async ({ projectId, worktreeId }, chatId, signal) => {
    const { createDaemonPipelineRunChatReader } =
      await import('./pipeline-run-chat-links');
    return createDaemonPipelineRunChatReader().readTranscript(
      { projectId, worktreeId },
      chatId,
      signal,
    );
  },
  holdsMessage: async ({ projectId, worktreeId }, chatId, messageId, limit) => {
    const { listedDaemonChatHoldsMessage } =
      await import('../canopy-runtime/daemon-chat-message-lookup');
    return listedDaemonChatHoldsMessage(
      { projectId, worktreeId, chatId },
      messageId,
      limit,
    );
  },
};

const loggedLosses = new Set<string>();

function logLostRows(attemptRef: string): void {
  if (loggedLosses.has(attemptRef)) return;
  loggedLosses.add(attemptRef);
  logMainProcessWarn(
    '[daemon-chat-turns] A completed turn lost rows of its transcript; its answer is not used',
    { attemptRef },
  );
}

function committedEnd(
  state: CommittedChatTurns,
  tab: PersistedChatTab,
  userMessageId: string,
): LaunchedTurnEnd | undefined {
  return launchedTurnEnd(state, tab, userMessageId, logLostRows);
}

function findTab(
  state: CommittedChatTurns | null,
  chatId: string,
): { readonly tab: PersistedChatTab; readonly archived: boolean } | undefined {
  const live = state?.tabsFile.tabs.find(({ id }) => id === chatId);
  if (live) return { tab: live, archived: false };
  const archived = state?.archivedTabs.find(({ id }) => id === chatId);
  return archived && { tab: archived, archived: true };
}

const isUser = ({ role }: PersistedChatMessage): boolean => role === 'user';

async function unrecordedOutcome(
  state: CommittedChatTurns,
  target: ScopeKey & { chatId: string },
  tab: PersistedChatTab,
  userMessageId: string,
  reads: DaemonTurnReads,
): Promise<{ outcome: DaemonTurnOutcome; acceptanceUnrecorded: boolean }> {
  const known = (
    outcome: DaemonTurnOutcome,
  ): { outcome: DaemonTurnOutcome; acceptanceUnrecorded: boolean } => ({
    outcome,
    acceptanceUnrecorded: false,
  });
  const { chatId } = target;
  const runtime = state.runtimeByChatId[chatId];
  const lastAccepted = tab.lastAcceptedUserMessageId;
  const queue = await reads.queue(target);
  const queued = queue.snapshots
    .find((snapshot) => snapshot.chatId === chatId)
    ?.queue.some(
      (row) =>
        row.id === userMessageId ||
        row.supersedesUserMessageId === userMessageId,
    );
  const active = runtime?.activeTurn?.userMessageId === userMessageId;
  if (
    queued ||
    runtime?.queuedMessageIds.includes(userMessageId) ||
    (queue.runningChatIds.has(chatId) &&
      (active || lastAccepted === userMessageId))
  )
    return known('pending');
  if (state.attemptsDropped) return known('pending');
  const status = runtime?.status;
  if (active || lastAccepted === userMessageId)
    switch (status) {
      case 'failed':
      case 'cancelled':
        return known(status);
      case 'idle':
      case 'completed':
        return known('completed');
      default:
        return known('pending');
    }
  if (lastAccepted === undefined)
    return { outcome: 'pending', acceptanceUnrecorded: true };
  const ids = (await reads.transcript(target, chatId))
    .filter(isUser)
    .map(({ id }) => id);
  const position = ids.indexOf(userMessageId);
  return known(
    position >= 0 && ids.indexOf(lastAccepted) > position
      ? 'completed'
      : 'pending',
  );
}

async function settle(
  target: DaemonTurnTarget,
  reads: DaemonTurnReads,
): Promise<DaemonSettledTurn> {
  const pending = (
    userMessageId: string | null,
    abandoned = false,
  ): DaemonSettledTurn => ({
    outcome: 'pending',
    userMessageId,
    abandoned,
    acceptanceUnrecorded: false,
  });
  const state = await reads.committed(target);
  const found = findTab(state, target.chatId);
  if (!state || !found) return pending(target.userMessageId);
  const { tab, archived } = found;
  if (target.userMessageId === null) {
    if (archived) return { ...pending(null), outcome: 'completed' };
    const first = (await reads.transcript(target, tab.id)).find(isUser)?.id;
    if (first === undefined) return pending(null);
    const { outcome } = await settle(
      { ...target, userMessageId: first },
      reads,
    );
    return { ...pending(null), outcome };
  }
  const { userMessageId, awaitingResume, abandoned } = resolveTurnSuccession(
    tab.interruptedTurns,
    target.userMessageId,
  );
  if (abandoned || (awaitingResume && archived))
    return {
      ...pending(userMessageId, abandoned),
      outcome: 'cancelled',
      ...(abandoned ? { endReason: 'abandoned' as const } : {}),
    };
  if (awaitingResume) return pending(userMessageId);
  const end = committedEnd(state, tab, userMessageId);
  const read = end
    ? { outcome: end.outcome, acceptanceUnrecorded: false }
    : archived
      ? { outcome: 'pending' as const, acceptanceUnrecorded: true }
      : await unrecordedOutcome(state, target, tab, userMessageId, reads);
  const endedAt = tab.turnEnds?.[userMessageId]?.endedAt;
  return {
    ...read,
    userMessageId,
    abandoned: end?.abandoned === true,
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(end?.abandoned
      ? { endReason: 'abandoned' as const }
      : tab.unacceptedTurnEnds?.[userMessageId] !== undefined
        ? { endReason: 'unaccepted' as const }
        : {}),
  };
}

export async function settledDaemonTurn(
  target: DaemonTurnTarget,
  reads: DaemonTurnReads = electronDaemonTurnReads,
): Promise<DaemonSettledTurn> {
  try {
    return await settle(target, reads);
  } catch (error) {
    logMainProcessWarn(
      '[daemon-chat-turns] How a turn ended could not be read; it is asked again',
      error,
    );
    return {
      outcome: 'pending',
      userMessageId: target.userMessageId,
      abandoned: false,
      acceptanceUnrecorded: false,
    };
  }
}

export async function awaitedDaemonTurn(
  target: DaemonTurnTarget,
  reads: DaemonTurnReads = electronDaemonTurnReads,
  now: () => number = Date.now,
): Promise<DaemonSettledTurn> {
  const read: { state?: CommittedChatTurns | null } = {};
  const settled = await settledDaemonTurn(target, {
    ...reads,
    committed: async (scope) => (read.state = await reads.committed(scope)),
  });
  const { outcome, abandoned, userMessageId } = settled;
  if (outcome !== 'cancelled' || abandoned || userMessageId === null)
    return settled;
  const found = findTab(read.state ?? null, target.chatId);
  return read.state &&
    found &&
    !found.archived &&
    resumesAfterToolSignIn(read.state, found.tab, userMessageId, now())
    ? { ...settled, outcome: 'pending' }
    : settled;
}

export async function recordedDaemonTurnEnd(
  target: ScopeKey & { chatId: string },
  userMessageId: string,
  reads: DaemonTurnReads = electronDaemonTurnReads,
  now: () => number = Date.now,
): Promise<'ended' | 'open' | 'never_ran' | 'unrecorded'> {
  const state = await reads.committed(target);
  const found = findTab(state, target.chatId);
  if (!state || !found) return 'open';
  const recorded = launchedTurnState(
    state,
    found.tab,
    userMessageId,
    now,
    logLostRows,
  );
  if (recorded) return recorded;
  if (!state.attemptsDropped) return 'unrecorded';
  const { outcome } = await unrecordedOutcome(
    state,
    target,
    found.tab,
    userMessageId,
    reads,
  );
  return outcome === 'pending' ? 'open' : 'ended';
}

export async function daemonAutomationOutcome(
  target: ScopeKey & { chatId: string },
  named: string | undefined,
  runId: string,
  reads: DaemonTurnReads = electronDaemonTurnReads,
): Promise<boolean | 'unavailable'> {
  const state = await reads.committed(target);
  const found = findTab(state, target.chatId);
  if (!state || !found) return false;
  const { tab, archived } = found;
  const terminal = isTerminalBackedInterfaceMode(tab.interfaceMode);
  for (const id of named ? [named] : [runId, `automation-${runId}`]) {
    const turn = resolveTurnSuccession(tab.interruptedTurns, id);
    if (turn.abandoned) return true;
    const end = committedEnd(state, tab, turn.userMessageId);
    if (!turn.awaitingResume && end && end.outcome !== 'pending') return true;
    if (terminal || archived) continue;
    if (turn.awaitingResume || end) return false;
    if (!named || !state.attemptsDropped) continue;
    const runtime = state.runtimeByChatId[tab.id];
    const queue = await reads.queue(target);
    if (
      runtime?.activeTurn ||
      runtime?.queuedMessages?.length ||
      runtime?.queuedMessageIds.length ||
      queue.runningChatIds.has(tab.id) ||
      queue.snapshots.some((row) => row.chatId === tab.id && row.queue.length)
    )
      return false;
    return (await reads.committed(target))?.revision === state.revision
      ? 'unavailable'
      : false;
  }
  return archived ? 'unavailable' : false;
}

export async function daemonHasTranscriptMessage(
  scope: ScopeKey,
  chatId: string,
  messageId: string,
  reads: DaemonMessageReads = electronDaemonTurnReads,
  unstarted: 'counts' | 'sent_again' = 'counts',
  limit?: ChatLookupLimit,
): Promise<boolean> {
  const state = await reads.committed(scope);
  limit?.signal?.throwIfAborted();
  const attempt = state
    ? newestLaunchAttempt(state, chatId, messageId)
    : undefined;
  const runtime = state?.runtimeByChatId[chatId];
  if (
    runtime?.queuedMessageIds.includes(messageId) ||
    runtime?.queuedMessages?.some(
      ({ request }) =>
        request.userMessageId === messageId ||
        request.consolidatedWatcherUserMessageIds?.includes(messageId),
    )
  )
    return true;
  if (attempt && unstarted === 'sent_again')
    return attempt.state === 'ended' && attempt.outcome === 'completed';
  if (attempt?.state === 'accepted' || attempt?.state === 'ended') return true;
  return reads.holdsMessage(scope, chatId, messageId, limit);
}

export async function readDaemonTurnSnapshot(
  { projectId, worktreeId }: ScopeKey,
  reads: Pick<DaemonTurnReads, 'committed'> = electronDaemonTurnReads,
): Promise<ChatStateSnapshot> {
  const state = await reads.committed({ projectId, worktreeId });
  if (!state) throw new Error('The scope has no committed chats');
  return {
    schemaVersion: 1,
    projectId,
    worktreeId,
    revision: state.revision,
    tabsFile: state.tabsFile,
    archives: [],
    runtimeByChatId: { ...state.runtimeByChatId },
    queue: [],
  };
}

type ActiveInput = Awaited<
  ReturnType<ActiveChatInputProvider['getActiveChatInput']>
>;

export async function daemonActiveChatInput(
  target: ScopeKey & { chatId: string },
  observed: () => Promise<ActiveInput>,
  reads: Pick<DaemonTurnReads, 'committed'> = electronDaemonTurnReads,
  now: () => number = Date.now,
): Promise<ActiveInput> {
  try {
    const state = await reads.committed(target);
    const launched = state && launchedChatInput(state, target.chatId, now);
    if (launched) return launched;
  } catch {
    return { state: 'unknown' };
  }
  return observed();
}
