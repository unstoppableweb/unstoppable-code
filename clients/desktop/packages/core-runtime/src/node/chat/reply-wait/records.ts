import type {
  ChatStateChangedEvent,
  ChatRuntimeState,
  PersistedChatTab,
  PersistedChatMessage,
} from '@canopy/agent-transcript/chat-state/types';
import { isInputLedger } from '@canopy/agent-transcript/chat-state/chat-input-delivery';
import {
  projectVisibleMessageText,
  visibleMessageRawText,
} from '../../../voice/visible-message';
import { recordedTurnEnd } from '../state/lib/chat-turn-ends';
import { resolveTurnSuccession } from '../state/lib/chat-turn-succession';
import type { ReplyRead } from './action';
import type { TurnSettlement } from './agent-reply-wait';
import type { ChatStateV2Repository } from '../state/services/chat-state-v2-repository';

export { resolveTurnSuccession };

export function recordedActiveInput(
  tab: PersistedChatTab,
  runtime: ChatRuntimeState | undefined,
): { state: 'active' | 'pending' | 'unknown'; inputId?: string } | undefined {
  if (
    runtime?.activeTurn &&
    (runtime.status === 'starting' ||
      runtime.status === 'streaming' ||
      runtime.status === 'completing' ||
      runtime.status === 'queued' ||
      (runtime.status === 'awaiting_input' &&
        runtime.error?.code !== 'interrupted'))
  )
    return { state: 'active', inputId: runtime.activeTurn.userMessageId };
  if (isInputLedger(tab.inputDelivery)) {
    const rows = tab.inputDelivery.rows;
    for (const row of rows) {
      const attempt = row.attempts.find(
        (candidate) => candidate.id === row.currentAttemptId,
      );
      if (
        attempt?.pickedUpAt !== undefined &&
        attempt.generation !== 'managed-terminal' &&
        attempt.turnSettledAt === undefined &&
        attempt.completedAt === undefined &&
        attempt.withdrawnAt === undefined
      )
        return {
          state: 'active',
          inputId: attempt.rootUserMessageId ?? row.id,
        };
    }
    const pending = rows.find((row) =>
      ['sending', 'pending', 'queued', 'editing'].includes(row.state),
    );
    if (pending) return { state: 'pending', inputId: pending.id };
    if (
      rows.some(
        (row) => row.state === 'uncertain' || row.state === 'cancelling',
      )
    )
      return { state: 'unknown' };
  }
  const queued = runtime?.queuedMessages?.[0];
  if (queued)
    return { state: 'pending', inputId: queued.request.userMessageId };
  return undefined;
}

export async function recordedTurnOutcome(
  tab: PersistedChatTab,
  runtime: ChatRuntimeState | undefined,
  watchedUserMessageId: string,
  held: (id: string) => Promise<boolean>,
  fullTranscript: () => Promise<readonly PersistedChatMessage[]>,
): Promise<TurnSettlement['outcome']> {
  const succession = resolveTurnSuccession(
    tab.interruptedTurns,
    watchedUserMessageId,
  );
  if (succession.abandoned) return 'cancelled';
  if (succession.awaitingResume) return 'pending';
  const { userMessageId } = succession;
  const ended =
    recordedTurnEnd(tab.turnEnds, userMessageId) ??
    (tab.unacceptedTurnEnds &&
    Object.prototype.hasOwnProperty.call(tab.unacceptedTurnEnds, userMessageId)
      ? tab.unacceptedTurnEnds[userMessageId]
      : undefined);
  if (ended) return ended;
  if (await held(userMessageId)) {
    return 'pending';
  }
  if (runtime?.queuedMessageIds.includes(userMessageId)) return 'pending';
  if (runtime?.activeTurn?.userMessageId === userMessageId) {
    switch (runtime.status) {
      case 'failed':
      case 'cancelled':
        return runtime.status;
      case 'idle':
      case 'completed':
        return 'completed';
      default:
        return 'pending';
    }
  }
  const lastAccepted = tab.lastAcceptedUserMessageId;
  if (lastAccepted === undefined) return 'pending';
  if (lastAccepted === userMessageId) return 'completed';
  const precedes = (messages: readonly PersistedChatMessage[]): boolean => {
    const ids = messages
      .filter((message) => message.role === 'user')
      .map((message) => message.id);
    const position = ids.indexOf(userMessageId);
    const acceptedPosition = ids.indexOf(lastAccepted);
    return position >= 0 && acceptedPosition > position;
  };
  if (
    Object.prototype.hasOwnProperty.call(tab, 'messages') &&
    precedes(tab.messages)
  )
    return 'completed';
  return precedes(await fullTranscript()) ? 'completed' : 'pending';
}

export function finalReplyMessage(
  messages: readonly PersistedChatMessage[],
  turn: {
    finalMessageIds: string[];
    continuations?:
      | Record<string, { complete: boolean; finalMessageIds: string[] }>
      | undefined;
  },
  readFailed: () => Error,
): PersistedChatMessage | undefined {
  const answered = Object.values(turn.continuations ?? {})
    .filter((continuation) => continuation.complete)
    .pop();
  const finalMessageIds = answered?.finalMessageIds.length
    ? answered.finalMessageIds
    : turn.finalMessageIds;
  for (const id of finalMessageIds) {
    if (!messages.some((message) => message.id === id)) throw readFailed();
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || !finalMessageIds.includes(message.id)) continue;
    if (message.role === 'assistant' && visibleMessageRawText(message))
      return message.silent === true ? undefined : message;
  }
  return undefined;
}

export type ReplyRepository = Pick<
  ChatStateV2Repository,
  'getState' | 'getTurnLaunchAttempts' | 'page' | 'hasMessage'
>;
export type ReplyTarget = {
  projectId: string;
  worktreeId: string;
  chatId: string;
};

export async function readRecordedReply(
  repository: ReplyRepository,
  target: ReplyTarget,
  turnId: string,
  signal: AbortSignal,
  ended: () => Promise<boolean>,
): Promise<ReplyRead> {
  const readFailed = (): Error =>
    new Error('Chat transcript could not be read.');
  const pageAt = (
    before?: number,
    revision?: number,
    view: { view?: 'turns' } = { view: 'turns' },
  ): ReturnType<ReplyRepository['page']> => {
    signal.throwIfAborted();
    return repository.page(target, target.chatId, before, revision, view);
  };
  let before: number | undefined;
  const first = await pageAt();
  const revision = first.transcriptRevision;
  const moved = async (): Promise<boolean> =>
    (await pageAt()).transcriptRevision !== revision;
  let page = first;
  for (let i = 0; i < 20; i++) {
    const turn = page.turns?.find(
      (row) => row.id === turnId && row.start >= (page.before ?? 0),
    );
    if (turn || page.before === undefined) {
      if (!turn || !(turn.complete || (await ended())))
        return { kind: 'not_settled' };
      let rows = page.messages;
      if (
        !turn.complete &&
        !turn.finalMessageIds.every((id) => rows.some((row) => row.id === id))
      )
        try {
          rows = (await pageAt(turn.end, revision, {})).messages;
        } catch (error) {
          if (await moved()) return { kind: 'not_settled' };
          throw error;
        }
      if (await moved()) return { kind: 'not_settled' };
      const messages = rows.map((message) => ({
        ...message,
        blocks: message.blocks.map((block) =>
          block.type === 'file_references'
            ? {
                ...block,
                references: block.references.map((reference) => ({
                  ...reference,
                  absolutePath: '',
                })),
              }
            : block,
        ),
      }));
      const message = finalReplyMessage(messages, turn, readFailed);
      if (!message) return { kind: 'no_reply' };
      return {
        kind: 'reply',
        reply: {
          messageId: message.id,
          ...projectVisibleMessageText(message, 8000),
          fullText: visibleMessageRawText(message),
        },
      };
    }
    if (page.before < 0 || page.before >= (before ?? page.totalMessages))
      throw readFailed();
    before = page.before;
    try {
      page = await pageAt(before, revision);
    } catch (error) {
      if (await moved()) return { kind: 'not_settled' };
      throw error;
    }
  }
  throw readFailed();
}

export interface ReplySource {
  repository: ReplyRepository;
  holdsUserMessage(target: ReplyTarget, id: string): boolean;
  subscribe(
    listener: (
      event: Pick<
        ChatStateChangedEvent,
        'projectId' | 'worktreeId' | 'changes'
      >,
    ) => void,
  ): () => void;
}
