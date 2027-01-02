import { type JSX, type ReactNode } from 'react';
import {
  ConfirmDialog,
  type ConfirmDialogErrorProps,
} from '@canopy/ui-shared/components';

interface DeleteConfirmModalBaseProps {
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  pendingLabel?: string;
  pending?: boolean;
  confirmTone?: 'destructive' | 'primary';
  dataTestId?: string;
  confirmTestId?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

type DeleteConfirmModalProps = DeleteConfirmModalBaseProps &
  ConfirmDialogErrorProps;

export function DeleteConfirmModal({
  title,
  message,
  confirmLabel = 'Delete',
  pendingLabel = 'Deleting…',
  pending = false,
  confirmTone = 'destructive',
  dataTestId,
  confirmTestId,
  onConfirm,
  onCancel,
  ...errorProps
}: DeleteConfirmModalProps): JSX.Element {
  return (
    <ConfirmDialog
      title={title}
      message={message}
      confirmLabel={confirmLabel}
      busyLabel={pendingLabel}
      busy={pending}
      {...errorProps}
      destructive={confirmTone === 'destructive'}
      dataTestId={dataTestId}
      confirmTestId={confirmTestId}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
