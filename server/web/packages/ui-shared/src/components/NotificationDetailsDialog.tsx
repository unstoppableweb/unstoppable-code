import type { JSX, ReactNode } from 'react';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { DialogModal } from '../primitives/DialogModal';
import { SPACE_ROLE_GAP_CLASS, type SpaceRole } from '../primitives/Stack';

export type NotificationDetailsTone = 'error' | 'info' | 'success' | 'warning';

function messageToneClasses(tone: NotificationDetailsTone | undefined): string {
  switch (tone) {
    case 'error':
      return 'border-line-destructive bg-destructive-subtle';
    case 'success':
      return 'border-line-positive bg-success-subtle';
    case 'warning':
      return 'border-line-attention bg-warning-subtle';
    case 'info':
      return 'bg-info-subtle';
    default:
      return '';
  }
}

export interface NotificationDetailsDialogProps {
  readonly title: ReactNode;
  readonly titleId?: string;
  readonly message: ReactNode;
  readonly onClose: () => void;
  readonly blockFromReplay?: boolean;
  readonly tone?: NotificationDetailsTone;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly slotGap?: SpaceRole;
  readonly dataTestId?: string;
  readonly trapFocus?: boolean;
}

export function NotificationDetailsDialog({
  title,
  titleId,
  message,
  onClose,
  blockFromReplay = false,
  tone,
  leading,
  trailing,
  slotGap,
  dataTestId,
  trapFocus = true,
}: NotificationDetailsDialogProps): JSX.Element {
  return (
    <DialogModal
      onClose={onClose}
      title={title}
      titleId={titleId}
      maxWidth="2xl"
      dataTestId={dataTestId}
      trapFocus={trapFocus}
    >
      <div
        className={`flex flex-1 flex-col overflow-hidden${slotGap === undefined ? '' : ` ${SPACE_ROLE_GAP_CLASS[slotGap]}`}`}
      >
        {leading}
        <div
          data-testid={
            dataTestId === undefined ? undefined : `${dataTestId}-body`
          }
          tabIndex={0}
          role="region"
          aria-label="Message"
          className={`${blockFromReplay ? REPLAY_BLOCK_CLASS : ''} focus-ring focus-ring-inset overflow-y-auto whitespace-pre-wrap rounded-lg border p-4 text-s fg-primary/90 ${messageToneClasses(tone)}`}
          style={{ maxHeight: '60vh' }}
        >
          {typeof message === 'string'
            ? message.replace(/\r\n?/g, '\n')
            : message}
        </div>
        {trailing}
      </div>
    </DialogModal>
  );
}
