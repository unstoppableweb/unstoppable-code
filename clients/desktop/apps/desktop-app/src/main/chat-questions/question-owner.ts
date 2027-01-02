import type { PersistedPendingQuestion } from '@canopy/desktop-shared/types';
import { IpcAppErrorRejection } from '@canopy/desktop-shared/ipc/app-error-rejection';
import { selectedWorkflowOwnerKeyNow } from '../pipeline-editor/workflow-scope-access';

export const OTHER_QUESTION_OWNER_MESSAGE =
  'This question was asked for another owner. Select that owner to answer it.';

export function isQuestionForOtherOwner(
  question: PersistedPendingQuestion | undefined,
): boolean {
  return (
    question?.questionOwner !== undefined &&
    question.answeredAt === undefined &&
    question.dismissedAt === undefined &&
    selectedWorkflowOwnerKeyNow() !== question.questionOwner
  );
}

export function isQuestionOwnerRefusal(outcome: {
  status: string;
  message?: string;
}): boolean {
  return (
    outcome.status === 'invalid' &&
    outcome.message === OTHER_QUESTION_OWNER_MESSAGE
  );
}

export function questionOwnerRejection(): Error {
  return new IpcAppErrorRejection(
    `Error: ${OTHER_QUESTION_OWNER_MESSAGE}`,
    undefined,
    undefined,
  );
}
