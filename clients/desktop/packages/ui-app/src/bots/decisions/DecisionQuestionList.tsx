'use client';

import { useId, type JSX } from 'react';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import {
  Badge,
  ChoiceField,
  ChoiceList,
  Stack,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { DECISIONS_COPY } from './decisions-copy';
import type { DecisionPicks } from './decisions-model';

export function DecisionQuestionList({
  decision,
  picks,
  disabled,
  onPick,
}: {
  readonly decision: BotDecisionView;
  readonly picks: DecisionPicks;
  readonly disabled: boolean;
  readonly onPick: (questionId: string, optionId: string) => void;
}): JSX.Element {
  const groupId = useId();
  const { questions } = decision.content;
  return (
    <Stack gap="item">
      {questions.map((question, index) => (
        <Stack key={question.id} gap="inline">
          <p
            id={`${groupId}-prompt-${String(index)}`}
            className={`${REPLAY_BLOCK_CLASS} text-s font-medium text-pretty fg-primary`}
          >
            {String(index + 1)}. {question.prompt}
          </p>
          <ChoiceList
            kind="radio"
            aria-labelledby={`${groupId}-prompt-${String(index)}`}
            data-testid={`decisions-question-${question.id}`}
          >
            {question.options.map((option) => (
              <ChoiceField
                key={option.id}
                layout="row"
                kind="radio"
                name={`${groupId}:${question.id}`}
                checked={picks[question.id] === option.id}
                disabled={disabled}
                onChange={(): void => onPick(question.id, option.id)}
                data-testid={`decisions-option-${question.id}-${option.id}`}
                label={
                  <>
                    <span className={REPLAY_BLOCK_CLASS}>{option.label}</span>
                    {option.recommended === true ? (
                      <>
                        {' '}
                        <Badge tone="info" size="compact">
                          {DECISIONS_COPY.recommended}
                        </Badge>
                      </>
                    ) : null}
                  </>
                }
                description={
                  option.detail === undefined ? undefined : (
                    <span className={REPLAY_BLOCK_CLASS}>{option.detail}</span>
                  )
                }
              />
            ))}
          </ChoiceList>
        </Stack>
      ))}
    </Stack>
  );
}
