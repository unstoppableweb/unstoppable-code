// CAN-8244 phase 01f3b: a Pipeline Editor turn's question belongs to the
// owner the turn was asked for (`questionOwner`), and settles only while that
// owner is selected.

import type { PersistedPendingQuestion } from '@canopy/desktop-shared/types';
import { IpcAppErrorRejection } from '@canopy/desktop-shared/ipc/app-error-rejection';
import { selectedWorkflowOwnerKeyNow } from '../pipeline-editor/workflow-scope-access';

/** Why a question may not be answered or dismissed now. */
export const OTHER_QUESTION_OWNER_MESSAGE =
  'This question was asked for another owner. Select that owner to answer it.';

/**
 * Whether an unsettled question was asked for an owner other than the one
 * selected now. Synchronous, so a settlement checks it in the tick it
 * commits. Questions with no owner (every chat but the Pipeline Editor's) are
 * never refused.
 */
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

/** Whether a settlement outcome is this refusal. */
export function isQuestionOwnerRefusal(outcome: {
  status: string;
  message?: string;
}): boolean {
  return (
    outcome.status === 'invalid' &&
    outcome.message === OTHER_QUESTION_OWNER_MESSAGE
  );
}

/**
 * The refusal carried as is over IPC, so the question card stays and says
 * why instead of treating the answer as stale.
 */
export function questionOwnerRejection(): Error {
  return new IpcAppErrorRejection(
    `Error: ${OTHER_QUESTION_OWNER_MESSAGE}`,
    undefined,
    undefined,
  );
}
