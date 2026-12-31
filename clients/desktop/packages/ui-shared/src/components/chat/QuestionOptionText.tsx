import type { JSX } from 'react';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';

export function QuestionOptionText({
  id,
  label,
  description,
  descriptionStyle = 'standard',
}: {
  readonly id?: string;
  readonly label: string;
  readonly description?: string;
  readonly descriptionStyle?: 'standard' | 'caption';
}): JSX.Element {
  return (
    <>
      <span
        id={id}
        className={`${REPLAY_BLOCK_CLASS} block whitespace-normal wrap-anywhere`}
      >
        {label}
      </span>
      {description && (
        <span
          className={`${REPLAY_BLOCK_CLASS} block whitespace-normal wrap-anywhere ${descriptionStyle === 'caption' ? 'text-xs fg-secondary' : 'fg-tertiary'}`}
        >
          {description}
        </span>
      )}
    </>
  );
}
