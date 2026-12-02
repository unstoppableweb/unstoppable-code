import type { JSX, ReactNode } from 'react';
import {
  DialogModal,
  SettingsButtonRow,
  SettingsMarkLabel,
} from '@canopy/ui-shared/components';

interface ProviderDialogProps {
  /** The provider's name: the row already says which account it uses. */
  readonly title: string;
  /** One line under the title, when the provider needs saying what it is. */
  readonly subtitle?: ReactNode;
  /** The opening row's test id; the dialog's is `<dataTestId>-dialog`. */
  readonly dataTestId: string;
  readonly onClose: () => void;
  /** The provider's settings, as plain rows on the dialog's own surface. */
  readonly children: ReactNode;
  /**
   * The dialog's actions while a step in it needs completing, such as
   * Connect for a server's address and key: Cancel first, the completing
   * action last. Left out, the dialog has no footer.
   */
  readonly footer?: ReactNode;
  /** The footer's action is running: the dialog can't be closed until it settles. */
  readonly busy?: boolean;
}

/**
 * A provider's settings, opened from its row on Settings, Providers. The
 * dialog holds settings only: the account and its Change account are on the
 * row, so nothing in here repeats them.
 */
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
  /** The provider's logo, at `size="md"`. */
  readonly mark: ReactNode;
  readonly title: string;
  /** One line under the name: the account, or what the provider is. */
  readonly subtitle: ReactNode;
  /** A badge after the name, such as Labs. */
  readonly badge?: ReactNode;
  /**
   * The row's mark: the chevron of a provider whose settings it opens, or
   * `add`, the plus of a provider not connected yet.
   */
  readonly trailing?: 'open' | 'add';
  /** The row's test id; Settings search scrolls to it for the provider. */
  readonly dataTestId: string;
  /** Opens the provider's dialog, which the page renders. */
  readonly onOpen: () => void;
}

/**
 * One provider on Settings › Providers: a row with its logo, name and one
 * line of state, that opens the provider's settings in a dialog. The page
 * stays a short list of providers instead of every option of every provider.
 *
 * The row only opens the dialog. The page holds whether it is open and
 * renders the {@link ProviderDialog} outside its lists: a row is mounted
 * again when its provider changes lists, and a dialog inside it would close
 * on the Connect or Disconnect pressed in it.
 */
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
