import type { JSX } from 'react';
import { StepRow } from './StepRow';
import { getToolFamilyIcon } from './tool-display-info';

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
