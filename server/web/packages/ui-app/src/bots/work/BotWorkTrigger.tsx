'use client';

import type { JSX, ReactNode } from 'react';
import { Button } from '@canopy/ui-shared/components';
import { Dot } from '@canopy/ui-shared/primitives/Badge';
import { BOT_WORK_COPY } from './bot-work-copy';

export interface BotWorkTriggerProps {
  /** The Bot's glyph and name, as the page header shows them. */
  readonly children: ReactNode;
  readonly open: boolean;
  /** An item waits on the person: an attention dot by the name. */
  readonly needsYou: boolean;
  readonly onToggle: () => void;
  /** The panel the button opens, for `aria-controls`. */
  readonly panelId?: string;
  readonly testId?: string;
}

/**
 * The Bot's glyph and name in the page header as one button that opens its
 * Work panel. Its accessible name is the static word "Work": a Bot's name is
 * masked from session replay. Nothing shows beside the name unless an item
 * needs the person.
 */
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
