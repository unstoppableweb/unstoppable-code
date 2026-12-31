import type { PersistedPendingQuestion } from '@canopy/desktop-shared/types';
import { IpcAppErrorRejection } from '@canopy/desktop-shared/ipc/app-error-rejection';

const personOnlyQuestions = new Set<string>();

export function markPersonOnlyChatQuestion(questionId: string): void {
  personOnlyQuestions.add(questionId);
}

export function isPersonOnlyChatQuestion(questionId: string): boolean {
  return personOnlyQuestions.has(questionId);
}

export const REMOTE_QUESTION_ANSWER_REFUSAL =
  'This question needs someone at the computer running the chat.';

export function isRemoteQuestionAnswerRefusal(outcome: {
  status: string;
  message?: string;
}): boolean {
  return (
    outcome.status === 'invalid' &&
    outcome.message === REMOTE_QUESTION_ANSWER_REFUSAL
  );
}

export function remoteQuestionAnswerRejection(): Error {
  return new IpcAppErrorRejection(
    `Error: ${REMOTE_QUESTION_ANSWER_REFUSAL}`,
    undefined,
    undefined,
  );
}

export function remoteQuestionAnswerRefused(
  pendingQuestions: readonly PersistedPendingQuestion[] | undefined,
  chatId: string,
  questionId: string,
): boolean {
  if (personOnlyQuestions.has(questionId)) return true;
  return (
    pendingQuestions?.some(
      (record) =>
        record.chatId === chatId &&
        (record.requestId === questionId || record.toolUseId === questionId) &&
        (personOnlyQuestions.has(record.requestId) ||
          (record.toolUseId !== undefined &&
            personOnlyQuestions.has(record.toolUseId)) ||
          record.questions.some(
            (question) =>
              question.secret === true || question.secretRequest !== undefined,
          )),
    ) === true
  );
}
