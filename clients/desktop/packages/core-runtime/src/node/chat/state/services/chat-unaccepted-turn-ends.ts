/**
 * How turns no provider accepted end: the canonical chat mutations that
 * record a queue cancel or a refused send on the chat, its transcript and its
 * runtime. Pure; kept apart from the turn-handoff commit layer so a host that
 * only records these ends does not bundle that layer.
 */
import {
  isUserTurnBoundary,
  unacceptedTurnTimerId,
  unsentPromptErrorId,
} from '@canopy/agent-transcript/lib/turn-boundary';
import type {
  ChatCoreMutation,
  ChatRuntimeState,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import { closeOpenPersistedTurnTimers } from '../lib/persisted-chat-settle';
import { withTurnEnd } from '../lib/chat-turn-ends';
import type { CanonicalChatState } from './chat-state-reducer';
import { UNFINISHED_RUNTIME_STATUSES } from './provider-event-helpers';

/** How a queue cancel ends its turn: failed, with the reason, when kept. */
export function cancelledTurnEnd(mutation: {
  keepPromptAsFailed?: true;
  lastErrorMessage?: string;
}): ['cancelled' | 'failed', string] {
  return mutation.keepPromptAsFailed
    ? ['failed', mutation.lastErrorMessage ?? 'Failed']
    : ['cancelled', 'Cancelled'];
}

export function recordUnacceptedTurnEnd(
  tab: PersistedChatTab,
  userMessageId: string,
  outcome: 'cancelled' | 'failed',
  endedAt: number,
): ChatCoreMutation {
  return {
    type: 'tab.metadata_patched',
    tabId: tab.id,
    patch: {
      ...(tab.trackedPlanImplementation?.userMessageId === userMessageId
        ? {
            turnEnds: withTurnEnd(
              tab.turnEnds,
              userMessageId,
              outcome,
              endedAt,
              tab.lastAcceptedUserMessageId,
            ),
          }
        : {}),
      unacceptedTurnEnds: {
        ...tab.unacceptedTurnEnds,
        [userMessageId]: outcome,
      },
    },
  };
}

/** The sentence the window showed for a prompt that was never sent. */
export function unsentPromptErrorRow(
  chatId: string,
  userMessageId: string,
  reason: string,
  timestamp: number,
  afterMessageId = userMessageId,
): ChatCoreMutation {
  return {
    type: 'message.upserted',
    chatId,
    afterMessageId,
    message: {
      id: unsentPromptErrorId(userMessageId),
      role: 'system',
      timestamp,
      blocks: [{ type: 'text', text: reason }],
    },
  };
}

function closeUnacceptedTurnTimer(
  tab: PersistedChatTab,
  userMessageId: string,
  startedAt: number,
  completedAt: number,
): ChatCoreMutation[] {
  const promptIndex = tab.messages.findIndex(
    (message) => message.id === userMessageId,
  );
  if (promptIndex < 0) return [];
  const after = tab.messages.slice(promptIndex + 1);
  const nextPrompt = after.findIndex(isUserTurnBoundary);
  const turn = nextPrompt < 0 ? after : after.slice(0, nextPrompt);
  const timed = turn.filter((message) =>
    message.blocks.some((block) => block.type === 'turn_timer'),
  );
  if (timed.length === 0)
    return [
      {
        type: 'message.upserted',
        chatId: tab.id,
        afterMessageId: userMessageId,
        message: {
          id: unacceptedTurnTimerId(userMessageId),
          role: 'system',
          timestamp: completedAt,
          blocks: [{ type: 'turn_timer', startedAt, completedAt }],
        },
      },
    ];
  return closeOpenPersistedTurnTimers(timed, completedAt)
    .filter((message, index) => message !== timed[index])
    .map((message) => ({
      type: 'message.upserted',
      chatId: tab.id,
      message,
    }));
}

export interface UnacceptedTurnEnd {
  readonly userMessageId: string;
  readonly startedAt: number;
  readonly outcome: 'cancelled' | 'failed';
  readonly reason: string;
}

/**
 * Records, in order, how turns no provider accepted ended: on their chat
 * (`unacceptedTurnEnds`, which turnOutcome reports, and with the time they
 * ended among its `turnEnds`, so a chat's latest end can be ordered),
 * closing each turn's timer in the transcript, and, while no other turn runs
 * the chat, in the chat's runtime, which then describes the last of them. Returns the chat
 * mutations and the runtime they leave, `runtime` itself when it is kept.
 */
export function recordUnacceptedTurnEnds(
  tab: PersistedChatTab,
  runtime: ChatRuntimeState | undefined,
  ends: readonly UnacceptedTurnEnd[],
  occurredAt: number,
): { mutations: ChatCoreMutation[]; runtime: ChatRuntimeState | undefined } {
  const unacceptedTurnEnds = { ...tab.unacceptedTurnEnds };
  let turnEnds = tab.turnEnds;
  const timers: ChatCoreMutation[] = [];
  let ended = runtime;
  for (const end of ends) {
    unacceptedTurnEnds[end.userMessageId] = end.outcome;
    // Keeps the last accepted end, which the chat's latest end is ordered
    // against.
    turnEnds = withTurnEnd(
      turnEnds,
      end.userMessageId,
      end.outcome,
      occurredAt,
      tab.trackedPlanImplementation?.userMessageId ??
        tab.lastAcceptedUserMessageId,
    );
    timers.push(
      ...closeUnacceptedTurnTimer(
        tab,
        end.userMessageId,
        end.startedAt,
        occurredAt,
      ),
    );
    if (
      ended !== undefined &&
      UNFINISHED_RUNTIME_STATUSES.includes(ended.status) &&
      ended.activeTurn?.userMessageId !== end.userMessageId
    )
      continue;
    ended = {
      status: end.outcome,
      queuedMessageIds: ended?.queuedMessageIds ?? [],
      ...(ended?.queuedMessages
        ? { queuedMessages: ended.queuedMessages }
        : {}),
      // The canonical turn state never saw this turn; keep it as it was.
      ...(ended?.turn !== undefined ? { turn: ended.turn } : {}),
      activeTurn: {
        userMessageId: end.userMessageId,
        startedAt: end.startedAt,
      },
      lastActivityAt: occurredAt,
      ...(end.outcome === 'failed'
        ? {
            error: {
              code: 'provider_error' as const,
              message: end.reason,
              retryable: true,
              occurredAt: new Date(occurredAt).toISOString(),
            },
          }
        : {}),
    };
  }
  return {
    mutations: [
      {
        type: 'tab.metadata_patched',
        tabId: tab.id,
        patch: { unacceptedTurnEnds, turnEnds },
      },
      ...timers,
    ],
    runtime: ended,
  };
}

export function unacceptedTurnMutationId(
  target: { chatId: string; userMessageId: string },
  outcome: 'cancelled' | 'failed',
): string {
  return `${target.chatId}:${target.userMessageId}:unaccepted:${outcome}`;
}

/**
 * The user messages of a chat whose transcript position does not mark the
 * start of a turn yet: queued sends, and the queued send the chat queue is
 * `dispatching` until its provider accepts it, which the chat persists before
 * its prompt event moves it to its dispatch position; and sends that ended
 * before any provider accepted them.
 */
export function provisionalTurnIds(
  state: CanonicalChatState,
  chatId: string,
  dispatching: string | undefined,
): ReadonlySet<string> {
  const tab =
    state.tabsFile.tabs.find((candidate) => candidate.id === chatId) ??
    state.archivesFile.archived.find((entry) => entry.tab.id === chatId)?.tab;
  const runtime = state.runtimeByChatId[chatId];
  const ids = new Set<string>([
    ...Object.keys(tab?.unacceptedTurnEnds ?? {}),
    ...(runtime?.queuedMessageIds ?? []),
    ...(runtime?.queuedMessages ?? []).map(
      (message) => message.request.userMessageId,
    ),
  ]);
  if (
    dispatching !== undefined &&
    dispatching !== tab?.lastAcceptedUserMessageId
  ) {
    ids.add(dispatching);
  }
  return ids;
}
