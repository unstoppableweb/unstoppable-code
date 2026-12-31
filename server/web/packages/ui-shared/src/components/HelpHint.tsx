import type { JSX } from 'react';
import { QuestionMarkIcon } from '../icons/AppIcons';
import { Tooltip } from '../primitives/Tooltip';

export function HelpHint({
  label,
  help,
  testId,
}: {
  readonly label: string;
  readonly help: string;
  readonly testId?: string;
}): JSX.Element {
  return (
    <Tooltip label={help} clamp={false} showOnPress>
      <span
        role="img"
        tabIndex={0}
        aria-label={`About ${label}: ${help}`}
        data-testid={testId}
        className="focus-ring inline-flex shrink-0 items-center justify-center rounded-full fg-tertiary hover:fg-secondary"
      >
        <QuestionMarkIcon size="xs" aria-hidden />
      </span>
    </Tooltip>
  );
}
