import type { JSX } from 'react';
import { StepRow } from './StepRow';
import { getToolFamilyIcon } from './tool-display-info';

/**
 * The agent's question is on its way: an answer was given or the question
 * hasn't reached the composer yet. A running step row, like any other step.
 */
export function AskUserQuestionPreparingRow(): JSX.Element {
  const QuestionIcon = getToolFamilyIcon('ask-user');
  return (
    <StepRow
      step
      icon={<QuestionIcon />}
      label="Preparing question…"
      running
      dataTestId="ask-user-question-preparing"
    />
  );
}
