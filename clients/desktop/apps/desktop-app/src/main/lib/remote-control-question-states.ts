import type {
  PersistedPendingQuestion,
  RemoteControlAskUserQuestionState,
} from '@canopy/desktop-shared/types';

export function projectRemoteControlQuestionStates(
  chatId: string,
  pending: readonly PersistedPendingQuestion[],
): RemoteControlAskUserQuestionState[] {
  return pending
    .filter(
      (entry) => entry.chatId === chatId && entry.dismissedAt === undefined,
    )
    .map((entry) => ({
      requestId: entry.requestId,
      ...(entry.toolUseId ? { toolUseId: entry.toolUseId } : {}),
      questions: entry.questions,
      answered: entry.answeredAt !== undefined,
      ...(entry.answeredAt !== undefined && entry.answers
        ? { answers: entry.answers }
        : {}),
    }));
}
