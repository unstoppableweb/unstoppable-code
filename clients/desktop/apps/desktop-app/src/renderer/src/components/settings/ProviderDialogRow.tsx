import type { JSX, ReactNode } from 'react';
import {
  DialogModal,
  SettingsButtonRow,
  SettingsMarkLabel,
} from '@canopy/ui-shared/components';

interface ProviderDialogProps {
  readonly title: string;
  readonly subtitle?: ReactNode;
  readonly dataTestId: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  readonly busy?: boolean;
}

export function ProviderDialog({
  title,
  subtitle,
  dataTestId,
  onClose,
  children,
  footer,
  busy = false,
}: ProviderDialogProps): JSX.Element {
  return (
    <DialogModal
      title={title}
      subtitle={subtitle}
      maxWidth="xl"
      onClose={onClose}
      closeOnBackdrop={!busy}
      closeButtonDisabled={busy}
      footer={footer}
      dataTestId={`${dataTestId}-dialog`}
    >
      <div className="flex flex-col gap-6">{children}</div>
    </DialogModal>
  );
}

interface ProviderDialogRowProps {
  readonly mark: ReactNode;
  readonly title: string;
  readonly subtitle: ReactNode;
  readonly badge?: ReactNode;
  readonly trailing?: 'open' | 'add';
  readonly dataTestId: string;
  readonly onOpen: () => void;
}

export function ProviderDialogRow({
  mark,
  title,
  subtitle,
  badge,
  trailing = 'open',
  dataTestId,
  onOpen,
}: ProviderDialogRowProps): JSX.Element {
  return (
    <SettingsButtonRow
      trailing={trailing}
      data-testid={dataTestId}
      aria-haspopup="dialog"
      onClick={onOpen}
      label={
        <SettingsMarkLabel
          mark={mark}
          title={title}
          badge={badge}
          subtitle={subtitle}
        />
      }
    />
  );
}
