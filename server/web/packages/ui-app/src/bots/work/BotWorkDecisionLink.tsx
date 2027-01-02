'use client';

import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/components';
import { BOT_WORK_COPY } from './bot-work-copy';

export function BotWorkDecisionLink({
  onOpen,
  testId,
}: {
  readonly onOpen: (() => void) | undefined;
  readonly testId: string;
}): JSX.Element {
  return onOpen === undefined ? (
    <span data-testid={testId}>{BOT_WORK_COPY.waitingForDecision}</span>
  ) : (
    <Button variant="link" onClick={onOpen} data-testid={testId}>
      {BOT_WORK_COPY.waitingForDecision}
    </Button>
  );
}

export function BotWorkDecisionLine({
  indent,
  ...link
}: {
  readonly indent: 'sm' | 'md';
  readonly onOpen: (() => void) | undefined;
  readonly testId: string;
}): JSX.Element {
  return (
    <div className="flex gap-2 px-2 pb-1 text-xs fg-secondary">
      <span
        aria-hidden="true"
        className={`shrink-0 ${indent === 'sm' ? 'w-4.5' : 'w-4'}`}
      />
      <BotWorkDecisionLink {...link} />
    </div>
  );
}
