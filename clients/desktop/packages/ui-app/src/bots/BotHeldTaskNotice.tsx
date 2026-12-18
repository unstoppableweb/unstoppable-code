'use client';

import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/primitives/Notice';
import { QueuedMessageBubble } from '@canopy/ui-shared/components/chat';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_HELD_TASK_COPY } from './bots-copy';

export interface BotHeldTaskNoticeProps {
  /** The Bot's Work at once now: how many tasks it runs at a time. */
  readonly workAtOnce: number;
  /** Opens the Bot's settings at Work at once. Absent: no Change button. */
  readonly onChange?: () => void;
  readonly testId?: string;
}

/**
 * The one quiet line in a held Bot task's chat (CAN-10290): the task waits
 * for a free slot and starts by itself, so it reads as a state, with no
 * icon and no warning ink. Change opens the Bot's Work at once.
 */
export function BotHeldTaskNotice({
  workAtOnce,
  onChange,
  testId = 'bot-held-task-notice',
}: BotHeldTaskNoticeProps): JSX.Element {
  return (
    <Notice
      intent="neutral"
      icon={null}
      title={BOT_HELD_TASK_COPY.title}
      data-testid={testId}
      {...(onChange === undefined
        ? {}
        : {
            actions: (
              <NoticeButton
                aria-label={BOT_HELD_TASK_COPY.changeLabel}
                onClick={onChange}
                data-testid={`${testId}-change`}
              >
                {BOT_HELD_TASK_COPY.change}
              </NoticeButton>
            ),
          })}
    >
      {BOT_HELD_TASK_COPY.limit(workAtOnce)}
    </Notice>
  );
}

/**
 * A held task's first message, greyed as queued in its chat until a slot
 * frees (CAN-10389). It takes the empty chat's place, so the chat reads as
 * waiting to start rather than empty. Display only: main sends it.
 */
export function BotHeldTaskQueuedMessage({
  text,
  testId = 'bot-held-task-queued-message',
}: {
  readonly text: string;
  readonly testId?: string;
}): JSX.Element {
  return (
    <div className={REPLAY_BLOCK_CLASS} data-testid={testId}>
      <QueuedMessageBubble message={{ id: testId, text }} />
    </div>
  );
}
