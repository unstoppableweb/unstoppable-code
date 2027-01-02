import { memo, type JSX, type ReactNode } from 'react';
import type {
  ChatWatcherFiredInfo,
  QueuedMessageWaitingReason,
} from '@canopy/protocol/remote-control/shell';
import { TrashIcon } from '../../icons/AppIcons';
import { Button } from '../../primitives/Button';
import { WakeTurnBoundary } from '../WakeTurnBoundary';
import { QueuedMessageReason } from './QueuedMessageReason';
import { watcherFiredPresentation } from './WatcherFiredTitle';

export interface QueuedWatcherRowProps {
  readonly watcherFired: ChatWatcherFiredInfo;
  readonly text: string;
  readonly reason?: string;
  readonly waitingReason?: QueuedMessageWaitingReason;
  readonly onCancel?: () => void;
  readonly pending?: boolean;
  readonly cancelLabel?: string;
  readonly footer?: ReactNode;
  readonly status?: ReactNode;
  readonly actions?: ReactNode;
  readonly dataTestId?: string;
}

export const QueuedWatcherRow = memo(function QueuedWatcherRow({
  watcherFired,
  text,
  reason,
  waitingReason,
  onCancel,
  pending = false,
  cancelLabel = 'Clear queued message',
  footer,
  status,
  actions,
  dataTestId = 'queued-watcher-row',
}: QueuedWatcherRowProps): JSX.Element {
  return (
    <div className="min-w-0" data-testid={dataTestId}>
      <WakeTurnBoundary
        queued
        status={status}
        watcher={watcherFired}
        followUp={watcherFiredPresentation(text, 'block', watcherFired)?.text}
        extraDetails={
          reason ? (
            <QueuedMessageReason reason={reason} spacing="parent" />
          ) : waitingReason !== undefined ? (
            <QueuedMessageReason
              waitingReason={waitingReason}
              spacing="parent"
            />
          ) : undefined
        }
        actions={
          actions ??
          (onCancel ? (
            <Button
              variant="ghost"
              size="compact"
              iconOnly
              data-testid="queued-message-cancel"
              disabled={pending}
              onClick={onCancel}
              aria-label={cancelLabel}
            >
              <TrashIcon size="sm" />
            </Button>
          ) : undefined)
        }
      />
      {footer}
    </div>
  );
});
