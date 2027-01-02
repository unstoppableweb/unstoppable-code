'use client';

import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/primitives/Notice';
import { QueuedMessageBubble } from '@canopy/ui-shared/components/chat';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_HELD_TASK_COPY } from './bots-copy';

export interface BotHeldTaskNoticeProps {
  readonly workAtOnce: number;
  readonly onChange?: () => void;
  readonly testId?: string;
}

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
