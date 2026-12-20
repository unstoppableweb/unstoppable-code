'use client';

/**
 * CAN-10162 R5: which of a Bot's schedules can't run on their own at its
 * mode, shown where the mode is set (its Bot mode dialog) and where its
 * routines are listed (its Schedules tab). Pure display: the host reads
 * the facts and the modes, and owns every action.
 */
import type { JSX } from 'react';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import { Button, Notice, NoticeButton } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { botModeLabel } from './bot-mode-copy';

export interface BotModeScheduleImpactItem {
  readonly id: string;
  readonly name: string;
  /** The mode its known steps need to run unattended. */
  readonly requiredMode: BotMode;
  readonly enabled: boolean;
}

export interface BotModeScheduleImpactProps {
  /** The mode the Bot is on now, or the one just chosen. */
  readonly mode: BotMode;
  readonly items: readonly BotModeScheduleImpactItem[];
  /** Opens the Bot mode dialog; absent inside it. */
  readonly onReview?: () => void;
  /** Opens a schedule, to pause or change it there. */
  readonly onOpenSchedule?: (id: string) => void;
  readonly testId?: string;
}

/** Nothing when every schedule can run at `mode`. */
export function BotModeScheduleImpact({
  mode,
  items,
  onReview,
  onOpenSchedule,
  testId = 'bot-mode-schedule-impact',
}: BotModeScheduleImpactProps): JSX.Element | null {
  if (items.length === 0) return null;
  const running = items.filter((item) => item.enabled).length;
  const title =
    items.length === 1
      ? `1 schedule can’t run on its own in ${botModeLabel(mode)}`
      : `${String(items.length)} schedules can’t run on their own in ${botModeLabel(mode)}`;
  return (
    <Notice
      intent="attention"
      title={title}
      data-testid={testId}
      actions={
        onReview === undefined ? undefined : (
          <NoticeButton
            variant="primary"
            onClick={onReview}
            data-testid={`${testId}-review`}
          >
            Review Bot mode
          </NoticeButton>
        )
      }
    >
      <div className="flex flex-col gap-1.5">
        <span className="block">
          Their steps need approval, and a scheduled run can’t ask you, so{' '}
          {running === 0
            ? 'they would stop at that step if turned on.'
            : 'they stop at that step.'}{' '}
          Raise the mode, or keep them paused.
        </span>
        <ul className="flex flex-col gap-1" aria-label="Affected schedules">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5"
              data-testid={`${testId}-item`}
            >
              {onOpenSchedule === undefined ? (
                <span className={`min-w-0 truncate ${REPLAY_MASK_CLASS}`}>
                  {item.name}
                </span>
              ) : (
                <span className={`min-w-0 truncate ${REPLAY_MASK_CLASS}`}>
                  <Button
                    variant="link"
                    onClick={(): void => onOpenSchedule(item.id)}
                  >
                    {item.name}
                  </Button>
                </span>
              )}
              <span className="shrink-0 fg-tertiary">
                needs {botModeLabel(item.requiredMode)}
                {item.enabled ? '' : ' · paused'}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </Notice>
  );
}
