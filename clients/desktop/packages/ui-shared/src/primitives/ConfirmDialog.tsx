'use client';

import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  DIALOG_CONFIRM_CHORD,
  DISMISS_CHORD,
  formatChord,
} from '../lib/shortcut-platform';
import { Button } from './Button';
import { CopyDetailsButton } from './CopyDetailsButton';
import { DialogModal } from './DialogModal';
import { LoadingSpinner } from './LoadingSpinner';
import { Stack } from './Stack';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { useNoticeErrorRecording } from './notice-error-recording';

export interface ConfirmDialogSecondaryAction {
  readonly label: string;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  readonly testId?: string;
}

interface ConfirmDialogBaseProps {
  readonly title: ReactNode;
  readonly message: ReactNode;
  readonly confirmLabel: string;
  readonly busyLabel?: string;
  readonly busy?: boolean;
  readonly errorDetails?: string;
  readonly destructive?: boolean;
  readonly onConfirm: () => void;
  readonly confirmDisabled?: boolean;
  readonly confirmTestId?: string;
  readonly onCancel: () => void;
  readonly dataTestId?: string;
  readonly cancelTestId?: string;
  readonly secondaryAction?: ConfirmDialogSecondaryAction;
  readonly children?: ReactNode;
  readonly focusCancel?: boolean;
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
  readonly ownerDocument?: Document;
}

export type ConfirmDialogErrorProps =
  | {
      errorMessage?: undefined;
      errorSource?: never;
      errorRecordingDisabled?: never;
    }
  | {
      errorMessage: string | null | undefined;
      errorSource: string;
      errorRecordingDisabled?: never;
    }
  | {
      errorMessage: string | null | undefined;
      errorSource?: never;
      errorRecordingDisabled: true;
    };

export type ConfirmDialogProps = ConfirmDialogBaseProps &
  ConfirmDialogErrorProps;

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  busyLabel,
  busy = false,
  errorMessage,
  errorSource,
  errorRecordingDisabled,
  errorDetails,
  destructive = false,
  onConfirm,
  confirmDisabled = false,
  onCancel,
  dataTestId,
  confirmTestId = 'confirm-dialog-confirm',
  cancelTestId = 'confirm-dialog-cancel',
  secondaryAction,
  children,
  focusCancel = false,
  restoreFocusRef,
  ownerDocument,
}: ConfirmDialogProps): JSX.Element {
  const messageId = useId();
  const errorRef = useNoticeErrorRecording({
    enabled:
      !!errorMessage && !errorRecordingDisabled && errorSource !== undefined,
    chokePoint: 'notice',
    identifier: errorSource,
    textKey: errorMessage ?? '',
    displayErrorCode: undefined,
  });
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const restingWidth = useRef<number | null>(null);
  const [busyMinWidth, setBusyMinWidth] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (!busy) {
      restingWidth.current = confirmRef.current?.offsetWidth ?? null;
      setBusyMinWidth(null);
      return;
    }
    setBusyMinWidth(restingWidth.current);
  }, [busy, confirmLabel]);

  const startOnCancel = destructive || focusCancel || confirmDisabled;
  const confirmIsDefault = !startOnCancel && !busy;
  return (
    <DialogModal
      variant={secondaryAction ? 'confirm-wide' : 'confirm'}
      onClose={busy ? (): void => undefined : onCancel}
      closeOnBackdrop={!busy}
      closeOnEscape={!busy}
      title={title}
      ariaDescribedBy={message ? messageId : undefined}
      dataTestId={dataTestId}
      trapFocus
      initialFocusRef={startOnCancel ? cancelRef : confirmRef}
      restoreFocusRef={restoreFocusRef}
      ownerDocument={ownerDocument}
    >
      <div className="flex flex-col gap-4.5 pt-1">
        <Stack gap="item">
          {message ? (
            <div id={messageId} className="text-s text-pretty fg-secondary">
              {message}
            </div>
          ) : null}
          {children ? <div>{children}</div> : null}
          {errorMessage && (
            <Stack gap="inline">
              <div
                ref={errorRef}
                role="alert"
                data-testid="confirm-dialog-error"
                className={`text-s text-pretty fg-destructive ${REPLAY_BLOCK_CLASS}`}
              >
                {errorMessage}
              </div>
              {errorDetails ? (
                <div>
                  <CopyDetailsButton details={errorDetails} />
                </div>
              ) : null}
            </Stack>
          )}
        </Stack>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            ref={cancelRef}
            variant="secondary"
            size="compact"
            onClick={onCancel}
            disabled={busy}
            className={secondaryAction ? 'mr-auto' : undefined}
            shortcut={formatChord(DISMISS_CHORD)}
            data-testid={cancelTestId}
          >
            Cancel
          </Button>
          {secondaryAction ? (
            <Button
              variant="secondary"
              size="compact"
              onClick={secondaryAction.onSelect}
              disabled={busy || secondaryAction.disabled}
              data-testid={secondaryAction.testId}
            >
              {secondaryAction.label}
            </Button>
          ) : null}
          <Button
            ref={confirmRef}
            variant={destructive ? 'destructive' : 'primary'}
            size="compact"
            onClick={onConfirm}
            disabled={busy || confirmDisabled}
            aria-busy={busy}
            shortcut={
              confirmIsDefault ? formatChord(DIALOG_CONFIRM_CHORD) : undefined
            }
            style={
              busy && busyMinWidth !== null
                ? { minWidth: busyMinWidth }
                : undefined
            }
            data-testid={confirmTestId}
          >
            {busy && (
              <LoadingSpinner
                className="shrink-0"
                dataTestId="confirm-dialog-spinner"
                decorative
              />
            )}
            {busy && busyLabel ? busyLabel : confirmLabel}
          </Button>
        </div>
      </div>
    </DialogModal>
  );
}
