'use client';

import type { JSX, ReactNode, RefObject } from 'react';
import {
  ConfirmDialog,
  type ConfirmDialogErrorProps,
} from '@canopy/ui-shared/primitives/ConfirmDialog';

interface SettingsConfirmDialogBaseProps {
  readonly title: ReactNode;
  readonly message: ReactNode;
  readonly confirmLabel: string;
  readonly busyLabel?: string;
  readonly busy?: boolean;
  readonly destructive?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly dataTestId?: string;
  readonly confirmTestId?: string;
  readonly errorDetails?: string;
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
}

export type SettingsConfirmDialogProps = SettingsConfirmDialogBaseProps &
  ConfirmDialogErrorProps;

export function SettingsConfirmDialog({
  title,
  message,
  confirmLabel,
  busyLabel,
  busy = false,
  destructive = false,
  onConfirm,
  onCancel,
  dataTestId,
  confirmTestId,
  errorDetails,
  restoreFocusRef,
  ...errorProps
}: SettingsConfirmDialogProps): JSX.Element {
  return (
    <ConfirmDialog
      title={title}
      message={message}
      confirmLabel={confirmLabel}
      busyLabel={busyLabel}
      busy={busy}
      destructive={destructive}
      onConfirm={onConfirm}
      onCancel={onCancel}
      dataTestId={dataTestId}
      confirmTestId={confirmTestId}
      cancelTestId="confirm-dialog-cancel"
      {...errorProps}
      errorDetails={errorDetails}
      restoreFocusRef={restoreFocusRef}
    />
  );
}
