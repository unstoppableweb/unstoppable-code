import { persistedAutomaticTurns } from '@canopy/agent-transcript/lib/automatic-turns';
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
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import { closeOpenPersistedTurnTimers } from '../lib/persisted-chat-settle';
import { withTurnEnd } from '../lib/chat-turn-ends';
import type { CanonicalChatState } from './chat-state-reducer';
import { UNFINISHED_RUNTIME_STATUSES } from './provider-event-helpers';

export {
  codexSettingsQuestionId,
  unsentPromptErrorId,
} from '@canopy/agent-transcript/lib/turn-boundary';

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

const AUTOMATIC_RESUME_NOTE =
  'The app was continuing an automatic message, not one you typed.';

export function automaticResumeNote(
  tab: Pick<PersistedChatTab, 'messages'>,
  runtime: Pick<ChatRuntimeState, 'queuedMessages'> | undefined,
  userMessageId: string,
): string | undefined {
  const { resumes, turns } = persistedAutomaticTurns(tab.messages);
  if (resumes.has(userMessageId)) return AUTOMATIC_RESUME_NOTE;
  if (tab.messages.some(({ id }) => id === userMessageId)) return undefined;
  const resumed = runtime?.queuedMessages?.find(
    ({ request }) => request.userMessageId === userMessageId,
  )?.request.autoResume?.resumesUserMessageId;
  return resumed !== undefined && turns.has(resumed)
    ? AUTOMATIC_RESUME_NOTE
    : undefined;
}

export function unsentPromptErrorRow(
  chatId: string,
  userMessageId: string,
  reason: string,
  timestamp: number,
  afterMessageId = userMessageId,
  note?: string,
): ChatCoreMutation {
  return {
    type: 'message.upserted',
    chatId,
    afterMessageId,
    message: {
      id: unsentPromptErrorId(userMessageId),
      role: 'system',
      timestamp,
      blocks: [
        { type: 'text', text: reason },
        ...(note === undefined ? [] : [{ type: 'text' as const, text: note }]),
      ],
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

export function provisionalTurnIds(
  state: CanonicalChatState,
  chatId: string,
  dispatching: string | undefined,
): ReadonlySet<string> {
  const tab =
    state.tabsFile.tabs.find((candidate) => candidate.id === chatId) ??
    state.archivesFile.archived.find((entry) => entry.tab.id === chatId)?.tab;
  return provisionalChatTurnIds(
    tab,
    state.runtimeByChatId[chatId],
    dispatching,
  );
}

export function provisionalChatTurnIds(
  tab: PersistedChatTab | undefined,
  runtime: ChatRuntimeState | undefined,
  dispatching?: string,
): ReadonlySet<string> {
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

export function turnMessages(
  messages: readonly PersistedChatMessage[],
  turnUserMessageId: string,
  provisional: ReadonlySet<string>,
): PersistedChatMessage[] | null {
  const start = messages.findIndex(
    (message) => message.id === turnUserMessageId && message.role === 'user',
  );
  if (start < 0) return null;
  const turn: PersistedChatMessage[] = [];
  for (const message of messages.slice(start + 1)) {
    if (message.role === 'user' && provisional.has(message.id)) continue;
    if (isUserTurnBoundary(message)) break;
    turn.push(message);
  }
  return turn;
}
