import type { PersistedPendingQuestion } from '@canopy/desktop-shared/types';
import { IpcAppErrorRejection } from '@canopy/desktop-shared/ipc/app-error-rejection';

// shortcut: kept for the process, one entry per hot-reload question; prune on
// settle if person-only questions become common.
const personOnlyQuestions = new Set<string>();

/**
 * Mark a question only a person may answer, such as consent to run Mods
 * (decision 21): an answer counts only when its caller vouches that a person
 * gave it (`answeredByPerson`), and an external agent's answer or dismissal
 * is refused. A remote controller's answer or dismissal is refused too
 * (CAN-7865): it needs a person at this computer.
 */
export function markPersonOnlyChatQuestion(questionId: string): void {
  personOnlyQuestions.add(questionId);
}

export function isPersonOnlyChatQuestion(questionId: string): boolean {
  return personOnlyQuestions.has(questionId);
}

/** Why a remote controller may not settle this question. */
export const REMOTE_QUESTION_ANSWER_REFUSAL =
  'This question needs someone at the computer running the chat.';

/**
 * Whether a settlement outcome is this refusal, not an ordinary invalid
 * answer a corrected one would fix.
 */
export function isRemoteQuestionAnswerRefusal(outcome: {
  status: string;
  message?: string;
}): boolean {
  return (
    outcome.status === 'invalid' &&
    outcome.message === REMOTE_QUESTION_ANSWER_REFUSAL
  );
}

/**
 * The legacy answer calls' refusal, carried as is over IPC: a plain error's
 * text would be replaced with generic reload copy, and the controlling
 * window would not say why.
 */
export function remoteQuestionAnswerRejection(): Error {
  return new IpcAppErrorRejection(
    `Error: ${REMOTE_QUESTION_ANSWER_REFUSAL}`,
    undefined,
    undefined,
  );
}

/**
 * Whether a remote controller's answer or dismissal of a chat question must
 * be refused (CAN-7865), leaving the question open on this computer: a
 * question only a person here may answer, a provider's secret prompt, or a
 * RequestSecrets form. Questions are matched by request ID or their
 * tool-use ID alias, as settlement matches them.
 */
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
