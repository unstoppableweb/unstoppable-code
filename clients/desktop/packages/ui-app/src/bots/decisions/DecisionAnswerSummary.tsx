'use client';

import type { JSX } from 'react';
import type {
  BotDecisionAnswer,
  BotDecisionView,
} from '@canopy/protocol/canopy-core';
import { Badge, Inline, Stack } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { DECISIONS_COPY } from './decisions-copy';
import { fileName } from './decisions-model';

const timeFormat = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  hour: 'numeric',
  minute: '2-digit',
});

export function formatWhen(iso: string): string {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? timeFormat.format(at) : iso;
}

export function AnswerDetails({
  decision,
  answer,
}: {
  readonly decision: BotDecisionView;
  readonly answer: BotDecisionAnswer;
}): JSX.Element {
  const picks =
    answer.kind === 'approve_with_changes'
      ? answer.picks.flatMap((pick) => {
          const question = decision.content.questions.find(
            (candidate) => candidate.id === pick.questionId,
          );
          const option = question?.options.find(
            (candidate) => candidate.id === pick.optionId,
          );
          return question === undefined || option === undefined
            ? []
            : [
                {
                  key: pick.questionId,
                  prompt: question.prompt,
                  label: option.label,
                },
              ];
        })
      : [];
  return (
    <>
      {picks.length === 0 ? null : (
        <ul
          className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-1 text-s fg-primary`}
        >
          {picks.map((pick) => (
            <li key={pick.key} className="text-pretty">
              <span className="fg-secondary">{pick.prompt}</span> {pick.label}
            </li>
          ))}
        </ul>
      )}
      {answer.note === undefined ? null : (
        <p className={`${REPLAY_BLOCK_CLASS} text-s text-pretty fg-primary`}>
          <span className="fg-secondary">{DECISIONS_COPY.noteLabel}: </span>
          {answer.note}
        </p>
      )}
      {answer.comments === undefined ? null : (
        <ul
          className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-1 text-s fg-primary`}
        >
          {answer.comments.map((comment, index) => (
            <li
              key={`${comment.artifactPath}:${String(index)}`}
              className="text-pretty"
            >
              <span className="fg-secondary">
                {comment.screenTitle ?? fileName(comment.artifactPath)}:{' '}
              </span>
              {comment.text}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function AnswerSummary({
  decision,
  answer,
  botName,
}: {
  readonly decision: BotDecisionView;
  readonly answer: BotDecisionAnswer;
  readonly botName: string;
}): JSX.Element {
  const nextStep =
    answer.kind === 'hold'
      ? DECISIONS_COPY.nextStepHeld(botName)
      : answer.kind === 'snooze'
        ? DECISIONS_COPY.nextStepSnoozed(formatWhen(answer.until))
        : DECISIONS_COPY.nextStepApproved(botName);
  return (
    <Stack gap="inline">
      <Inline gap="inline" align="center">
        <Badge
          tone={
            answer.kind === 'hold' || answer.kind === 'snooze'
              ? 'neutral'
              : 'success'
          }
        >
          {DECISIONS_COPY.answerKinds[answer.kind]}
        </Badge>
      </Inline>
      <AnswerDetails decision={decision} answer={answer} />
      <p
        className="text-s text-pretty fg-secondary"
        data-testid="decisions-next-step"
      >
        <span className="fg-tertiary">{DECISIONS_COPY.nextStep}: </span>
        {nextStep}
      </p>
    </Stack>
  );
}
