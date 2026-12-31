'use client';

import {
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import { ConfirmDialog } from '../primitives/ConfirmDialog';

interface UninstallConfirmDialogBaseProps {
  readonly title: ReactNode;
  readonly message: ReactNode;
  readonly onConfirm: () => Promise<string | null>;
  readonly confirmDisabled?: boolean;
  readonly onCancel: () => void;
  readonly onUninstalled: () => void;
  readonly fallbackErrorMessage?: string;
  readonly confirmLabel?: string;
  readonly busyLabel?: string;
  readonly dataTestId?: string;
  readonly confirmTestId?: string;
  readonly cancelTestId?: string;
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
}

export type UninstallConfirmDialogProps = UninstallConfirmDialogBaseProps &
  (
    | {
        readonly errorSource: string;
        readonly errorRecordingDisabled?: never;
      }
    | {
        readonly errorSource?: never;
        readonly errorRecordingDisabled: true;
      }
  );

export function UninstallConfirmDialog({
  title,
  message,
  onConfirm,
  confirmDisabled = false,
  onCancel,
  onUninstalled,
  fallbackErrorMessage = 'Could not uninstall. Try again.',
  confirmLabel = 'Uninstall',
  busyLabel = 'Uninstalling…',
  dataTestId = 'uninstall-confirm-dialog',
  confirmTestId = 'uninstall-confirm-dialog-confirm',
  cancelTestId = 'uninstall-confirm-dialog-cancel',
  restoreFocusRef,
  ...errorProps
}: UninstallConfirmDialogProps): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const confirm = async (): Promise<void> => {
    if (confirmDisabled || inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    let failure: string | null;
    try {
      failure = await onConfirm();
    } catch {
      failure = fallbackErrorMessage;
    }
    inFlightRef.current = false;
    setBusy(false);
    if (failure === null) {
      onUninstalled();
      return;
    }
    setError(failure);
  };

  return (
    <ConfirmDialog
      title={title}
      message={message}
      confirmLabel={confirmLabel}
      confirmDisabled={confirmDisabled}
      busyLabel={busyLabel}
      busy={busy}
      destructive
      focusCancel
      {...(errorProps.errorSource === undefined
        ? { errorMessage: error, errorRecordingDisabled: true as const }
        : { errorMessage: error, errorSource: errorProps.errorSource })}
      dataTestId={dataTestId}
      confirmTestId={confirmTestId}
      cancelTestId={cancelTestId}
      restoreFocusRef={restoreFocusRef}
      onConfirm={(): void => {
        void confirm();
      }}
      onCancel={(): void => {
        if (busy) return;
        setError(null);
        onCancel();
      }}
    />
  );
}
