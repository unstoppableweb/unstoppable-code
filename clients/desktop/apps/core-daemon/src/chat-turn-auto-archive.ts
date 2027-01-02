import { autoArchiveTurnMutations } from '@canopy/core-runtime/node/chat/state/services/chat-turn-handoff-commit';
import { emptyCompletionTurn } from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isChatTurnRun, newestChatTurnRun } from './chat-host-ports';
import type {
  ChatTurnLaunchAttemptRecord,
  ChatTurnLaunchAttemptsView,
} from './chat-host-ports';

type State = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];

export function turnAutoArchiveMutations(
  current: State,
  view: ChatTurnLaunchAttemptsView,
  record: ChatTurnLaunchAttemptRecord,
): Mutation[] {
  const { chatId, messageId, state, claim } = record;
  if (!claim || !isChatTurnRun(record)) return [];
  if (state === 'accepted')
    return autoArchiveTurnMutations(current, chatId, { id: claim.turnRunId });
  if (
    newestChatTurnRun(view.toLedger().records, chatId)?.attemptRef !==
    record.attemptRef
  )
    return [];
  const unanswered =
    record.transcriptIncomplete === true ||
    emptyCompletionTurn(current.runtimeByChatId[chatId]) === messageId;
  return autoArchiveTurnMutations(current, chatId, {
    id: claim.turnRunId,
    outcome:
      record.outcome === 'completed' && !unanswered
        ? 'completed'
        : record.outcome === 'cancelled' || record.outcome === 'interrupted'
          ? 'cancelled'
          : 'failed',
  });
}
