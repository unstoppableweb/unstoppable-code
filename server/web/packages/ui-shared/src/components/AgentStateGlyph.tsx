import type { JSX } from 'react';
import { useContinuousMotion } from '../lib/continuous-motion';
import { HourglassIcon } from '../icons/AppIcons';
import { Dot } from '../primitives/Badge';
import { ThinkingSpinner } from '../primitives/ThinkingSpinner';
import { Tooltip } from '../primitives/Tooltip';

export type AgentState = 'working' | 'background' | 'held';

export const HELD_TASK_GLYPH_LABEL = 'Waiting for a free slot';

export function backgroundTasksLabel(count: number): string {
  return count === 1
    ? '1 background task running'
    : `${count} background tasks running`;
}

export interface AgentStateGlyphProps {
  state: AgentState;
  backgroundTasks?: number;
  slot?: 'row' | 'inline';
  sizePx?: number;
  unread?: boolean;
  tooltip?: boolean;
  testId?: string;
}

const SLOT_CLASS_NAMES = {
  row: 'inline-flex h-5 w-6 shrink-0 items-center justify-center',
  inline: 'inline-flex shrink-0 items-center justify-center',
} as const;

export function AgentStateGlyph({
  state,
  backgroundTasks = 0,
  slot = 'inline',
  sizePx,
  unread = false,
  tooltip = true,
  testId,
}: AgentStateGlyphProps): JSX.Element {
  const pulseRef = useContinuousMotion<HTMLSpanElement>(state === 'background');
  const label =
    state === 'working'
      ? 'Working'
      : state === 'held'
        ? HELD_TASK_GLYPH_LABEL
        : backgroundTasksLabel(backgroundTasks);
  const spinner =
    state === 'held' ? (
      <span className="inline-flex h-3 w-3 items-center justify-center fg-tertiary">
        <HourglassIcon size="xs" />
      </span>
    ) : state === 'working' ? (
      <span className="inline-flex h-3 w-3 items-center justify-center">
        <ThinkingSpinner tone={unread ? 'unread' : 'accent'} sizePx={sizePx} />
      </span>
    ) : (
      <>
        <span
          ref={pulseRef}
          className="canopy-background-pulse inline-flex h-3 w-3 items-center justify-center motion-reduce:hidden"
        >
          <Dot tone={unread ? 'unread' : 'filter'} />
        </span>
        <span className="hidden h-3 w-3 items-center justify-center motion-reduce:inline-flex">
          <Dot
            tone={unread ? 'unread' : 'filter'}
            variant="ring"
            size="large"
          />
        </span>
      </>
    );
  if (!tooltip) {
    return (
      <span
        className={SLOT_CLASS_NAMES[slot]}
        aria-hidden="true"
        data-testid={testId}
      >
        {spinner}
      </span>
    );
  }
  return (
    <Tooltip label={label}>
      <span
        className={SLOT_CLASS_NAMES[slot]}
        role="img"
        aria-label={label}
        data-testid={testId}
      >
        {spinner}
      </span>
    </Tooltip>
  );
}
