import type { ChatPromptTiming } from '@canopy/app-state';
import type { RemoteControlChatMessageView } from '@/components/remote-control/remote-control-types';
import type {
  RemoteControlChatMessage,
  RemoteControlChatTurnGroup,
} from '@canopy/protocol/remote-control/shell';
import { isTurnAwaitingFirstOutput, readTurnHeader } from '@canopy/ui-app';
import { resolveTurnCompletionStatus } from '@canopy/ui-shared/components';

export interface StandaloneSubmission extends ChatPromptTiming {
  chatId: string;
  userMessageId: string;
}

export interface PendingStandaloneSend extends StandaloneSubmission {
  commandId: string;
}

export function trackStandaloneSubmission(
  submissions: ReadonlyMap<string, StandaloneSubmission>,
  opened: StandaloneSubmission | undefined,
  chatId: string | null | undefined,
  messages: readonly RemoteControlChatMessageView[],
  now?: number,
): ReadonlyMap<string, StandaloneSubmission> {
  if (!chatId) return submissions;
  const existing = submissions.get(chatId);
  const prompt = existing ?? (opened?.chatId === chatId ? opened : undefined);
  if (!prompt || prompt.acknowledgedAt !== undefined) return submissions;
  const matched = messages.some(
    (message) =>
      message.role === 'user' &&
      message.localChatId === chatId &&
      message.localMessageId === prompt.userMessageId,
  );
  if (!matched && existing) return submissions;
  return new Map(submissions).set(
    chatId,
    matched ? { ...prompt, acknowledgedAt: now ?? Date.now() } : prompt,
  );
}

export function firstTurnHeader(
  renderedTurns: readonly RemoteControlChatTurnGroup[],
  messagesById: Readonly<Record<string, RemoteControlChatMessage>>,
  submittedPrompt: StandaloneSubmission | undefined,
  turnInFlight: boolean,
):
  | (Pick<ReturnType<typeof readTurnHeader>, 'timer' | 'runId' | 'timerId'> & {
      prompt: RemoteControlChatMessage;
      live: boolean;
      starting: boolean;
      completionStatus: ReturnType<typeof resolveTurnCompletionStatus>;
    })
  | null {
  const turn = renderedTurns[0];
  if (!turn || turn.wake) return null;
  const prompt = messagesById[turn.userMessageId];
  if (prompt?.role !== 'user') return null;
  const rows = [
    ...turn.intermediateMessageIds,
    ...turn.finalMessageIds,
  ].flatMap((id) => messagesById[id] ?? []);
  const submission =
    submittedPrompt?.chatId === prompt.chatId &&
    submittedPrompt.userMessageId === prompt.messageId
      ? submittedPrompt
      : { startedAt: prompt.createdAtMs };
  const lastId = turn.finalMessageIds[turn.finalMessageIds.length - 1];
  const { timer, turnSettled, recordedEnd, timerId, runId } = readTurnHeader(
    rows,
    lastId ? messagesById[lastId] : undefined,
    submission,
    prompt.createdAtMs,
  );
  const live =
    !turnSettled && !recordedEnd && turnInFlight && renderedTurns.length === 1;
  if (!live && !turnSettled) return null;
  const starting = live && isTurnAwaitingFirstOutput(turn, messagesById);
  return {
    prompt,
    live,
    starting,
    timer,
    runId,
    timerId,
    completionStatus: resolveTurnCompletionStatus({
      settled: !live,
      recorded: recordedEnd,
    }),
  };
}
