'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type {
  QueuedMessageQueueStall,
  QueuedMessageStallReason,
} from '@canopy/protocol/remote-control/shell';
import { Notice, NoticeButton } from '../../primitives/Notice';

export const QUEUED_MESSAGES_STALL_COPY: Readonly<
  Record<QueuedMessageStallReason, { title: string; message: string }>
> = {
  turn_not_released: {
    title: "Queued messages aren't starting",
    message: 'The last reply ended but is still holding this chat.',
  },
  turn_failed: {
    title: "Queued messages aren't starting",
    message:
      'The last reply ended with an error and is still holding this chat.',
  },
  turn_saving: {
    title: 'Queued messages are waiting',
    message: "The last reply is still being saved. They start once it's done.",
  },
  question: {
    title: 'Queued messages are waiting',
    message: "They start after you answer the agent's question.",
  },
  approval: {
    title: 'Queued messages are waiting',
    message: "They start after you approve or deny the agent's request.",
  },
  dispatch_starting: {
    title: 'Queued messages are waiting',
    message: 'Another message is starting. They start after it.',
  },
  login_required: {
    title: 'Queued messages are waiting',
    message: 'They start after you log in again.',
  },
  editing: {
    title: 'Queued messages are waiting',
    message:
      'The next message is being edited. They start once you save or cancel the edit.',
  },
};

export const QUEUED_MESSAGES_START_NOW_LABEL = 'Start now';
export const QUEUED_MESSAGES_STARTING_LABEL = 'Starting…';

export interface QueuedMessagesStallNoticeProps {
  readonly stall: QueuedMessageQueueStall;
  readonly message?: string;
  readonly onStartNow?: () => Promise<unknown> | void;
  readonly className?: string;
}

export function QueuedMessagesStallNotice({
  stall,
  message,
  onStartNow,
  className,
}: QueuedMessagesStallNoticeProps): JSX.Element {
  const copy = QUEUED_MESSAGES_STALL_COPY[stall.reason];
  const [starting, setStarting] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  const canStartNow = stall.canStartNow === true && onStartNow !== undefined;
  const startNow = useCallback((): void => {
    if (onStartNow === undefined || starting) return;
    setStarting(true);
    void Promise.resolve()
      .then(onStartNow)
      .catch(() => undefined)
      .finally(() => {
        if (mounted.current) setStarting(false);
      });
  }, [onStartNow, starting]);
  return (
    <Notice
      intent={stall.canStartNow === true ? 'attention' : 'neutral'}
      title={copy.title}
      className={className}
      data-testid="queued-messages-stall-notice"
      data-stall-reason={stall.reason}
      aria-busy={starting || undefined}
      actions={
        canStartNow ? (
          <NoticeButton
            variant="primary"
            busy={starting}
            busyLabel={QUEUED_MESSAGES_STARTING_LABEL}
            onClick={startNow}
            data-testid="queued-messages-start-now"
          >
            {QUEUED_MESSAGES_START_NOW_LABEL}
          </NoticeButton>
        ) : undefined
      }
    >
      {message ?? copy.message}
    </Notice>
  );
}

export function queuedMessagesStall<
  Row extends { readonly queueStall?: QueuedMessageQueueStall },
>(
  rows: readonly Row[],
): { readonly row: Row; readonly stall: QueuedMessageQueueStall } | undefined {
  for (const row of rows) {
    if (row.queueStall !== undefined) return { row, stall: row.queueStall };
  }
  return undefined;
}
