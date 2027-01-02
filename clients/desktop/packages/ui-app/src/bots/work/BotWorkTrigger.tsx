'use client';

import type { JSX, ReactNode } from 'react';
import { Button } from '@canopy/ui-shared/components';
import { Dot } from '@canopy/ui-shared/primitives/Badge';
import { BOT_WORK_COPY } from './bot-work-copy';

export interface BotWorkTriggerProps {
  readonly children: ReactNode;
  readonly open: boolean;
  readonly needsYou: boolean;
  readonly onToggle: () => void;
  readonly panelId?: string;
  readonly testId?: string;
}

export function BotWorkTrigger({
  children,
  open,
  needsYou,
  onToggle,
  panelId,
  testId = 'bot-work-trigger',
}: BotWorkTriggerProps): JSX.Element {
  return (
    <Button
      variant="ghost"
      size="compact"
      aria-label={BOT_WORK_COPY.open}
      aria-expanded={open}
      {...(panelId === undefined ? {} : { 'aria-controls': panelId })}
      onClick={onToggle}
      className="min-w-0"
      data-testid={testId}
    >
      <span className="flex min-w-0 items-center gap-2">
        {children}
        {needsYou ? (
          <span data-testid={`${testId}-needs-you`}>
            <Dot tone="attention" />
          </span>
        ) : null}
      </span>
    </Button>
  );
}
