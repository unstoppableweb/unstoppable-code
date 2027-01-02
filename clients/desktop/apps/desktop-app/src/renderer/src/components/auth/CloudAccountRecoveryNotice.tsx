import { type JSX, useState } from 'react';
import {
  ConfirmDialog,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';

export interface CloudAccountRecoveryNoticeProps {
  resetting: boolean;
  errorMessage?: string | null;
  onReset: () => Promise<boolean>;
  className?: string;
}

export function CloudAccountRecoveryNotice({
  resetting,
  errorMessage,
  onReset,
  className,
}: CloudAccountRecoveryNoticeProps): JSX.Element {
  const [confirmOpen, setConfirmOpen] = useState(false);

  const handleConfirm = (): void => {
    if (resetting) return;
    void onReset().then((ok) => {
      if (ok) setConfirmOpen(false);
    });
  };

  return (
    <>
      <Notice
        intent="attention"
        className={`text-left ${className ?? ''}`}
        data-testid="cloud-account-recovery-notice"
        title="Saved login can't be read"
        actions={
          <NoticeButton
            variant="secondary"
            disabled={resetting}
            busy={resetting}
            busyLabel="Resetting…"
            onClick={(): void => setConfirmOpen(true)}
            data-testid="cloud-account-recovery-reset"
          >
            Reset saved login
          </NoticeButton>
        }
      >
        Another copy of the app may have changed it. Reset it to log in again.
      </Notice>
      {confirmOpen && (
        <ConfirmDialog
          title="Reset saved login?"
          message="Resetting keeps a local backup, removes downloaded shared-cloud data from this device, and you'll log in again. Your cloud account isn't deleted."
          confirmLabel="Reset saved login"
          busyLabel="Resetting…"
          busy={resetting}
          errorMessage={errorMessage}
          errorRecordingDisabled
          destructive
          onConfirm={handleConfirm}
          onCancel={(): void => setConfirmOpen(false)}
          dataTestId="cloud-account-recovery-confirm"
          confirmTestId="cloud-account-recovery-confirm-button"
        />
      )}
    </>
  );
}
