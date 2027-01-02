'use client';
import type { JSX } from 'react';
import type { W5RecoveryStatus } from '@canopy/protocol/remote-control/shell';
import {
  w5RecoveryDetails,
  w5RecoveryDetailsCount,
  w5RecoveryGuidance,
  W5_RECOVERY_QUIT_ALL_GUIDANCE,
} from '../lib/w5-recovery-copy';
import {
  BackgroundServiceNotice,
  type BackgroundServiceNoticeProps,
} from './BackgroundServiceNotice';
import { Button } from '../primitives/Button';
import { CopyDetailsButton } from '../primitives/CopyDetailsButton';
import { ToastCardNotice } from '../primitives/ToastNotice';

export interface W5RecoveryNoticeProps {
  readonly status?: W5RecoveryStatus;
  readonly dismissed?: boolean;
  readonly onDismiss?: () => void;
  readonly service?: Omit<BackgroundServiceNoticeProps, 'recovery'>;
  readonly archiveRecovery?: {
    readonly unavailable: boolean;
    readonly cleanupOnly?: boolean;
    readonly readOnly?: boolean;
    readonly onReview: () => void;
    readonly onDismiss?: () => void;
  };
  readonly canRecover?: boolean;
  readonly onRecover?: () => void;
  readonly busy?: boolean;
}

export function W5RecoveryNotice({
  service,
  ...props
}: W5RecoveryNoticeProps): JSX.Element | null {
  return (
    <>
      {service ? (
        <BackgroundServiceNotice {...service} recovery={props.status} />
      ) : null}
      <BlockedChangesNotice {...props} />
    </>
  );
}

function BlockedChangesNotice({
  status,
  archiveRecovery,
  dismissed = false,
  onDismiss,
  canRecover = false,
  onRecover,
  busy = false,
}: Omit<W5RecoveryNoticeProps, 'service'>): JSX.Element | null {
  const cold =
    status && status.state !== 'hidden' && !dismissed ? status : null;
  if (!cold && !archiveRecovery) return null;
  const restart = cold?.state === 'restart-required';
  const complete = cold?.state === 'complete';
  const entries = cold?.entries ?? [];
  const recoverable = Boolean(canRecover && cold?.canRecover && onRecover);
  return (
    <ToastCardNotice
      intent={complete && !archiveRecovery ? 'positive' : 'attention'}
      title={
        !cold
          ? archiveRecovery?.cleanupOnly && !archiveRecovery.readOnly
            ? 'Archive cleanup available'
            : 'Archive recovery needs attention'
          : restart
            ? 'Workspace recovery needs a restart'
            : complete
              ? 'Workspace recovery finished'
              : cold.state === 'refused'
                ? 'Workspace recovery needs attention'
                : 'Some workspace changes are blocked'
      }
      onDismiss={
        (cold && onDismiss) || archiveRecovery?.onDismiss
          ? () => {
              if (cold) onDismiss?.();
              archiveRecovery?.onDismiss?.();
            }
          : undefined
      }
      dismissDisabled={busy && Boolean(cold)}
      dismissLabel={
        cold
          ? archiveRecovery
            ? 'Dismiss workspace and archive recovery notice'
            : 'Dismiss workspace recovery notice'
          : 'Dismiss archive recovery notice'
      }
      data-testid="w5-recovery-notice"
      actions={
        archiveRecovery || recoverable || entries.length > 0 ? (
          <>
            {entries.length > 0 ? (
              <CopyDetailsButton
                details={w5RecoveryDetails(entries)}
                size="sm"
                data-testid="w5-recovery-copy-details"
              />
            ) : null}
            {archiveRecovery ? (
              <Button
                size="sm"
                onClick={archiveRecovery.onReview}
                data-testid="worktree-live-recovery-notice"
              >
                {archiveRecovery.cleanupOnly && !archiveRecovery.readOnly
                  ? 'Open archive cleanup'
                  : 'Review archive recovery'}
              </Button>
            ) : null}
            {canRecover && cold?.canRecover && onRecover ? (
              <Button
                size="sm"
                loading={busy}
                loadingLabel="Preparing recovery…"
                loadingSpinnerOnly
                busyAppearance="preserved"
                onClick={onRecover}
                data-testid="w5-recovery-start"
              >
                Restart for recovery
              </Button>
            ) : null}
          </>
        ) : undefined
      }
    >
      {archiveRecovery ? (
        <p>
          {archiveRecovery.unavailable
            ? "Some archive recovery records couldn't be checked."
            : archiveRecovery.readOnly
              ? 'Some archives on the connected computer need recovery or cleanup. Review them here, then finish on that computer.'
              : archiveRecovery.cleanupOnly
                ? 'The archives finished. Leftover saved change data still needs cleanup.'
                : 'Some archives need recovery or cleanup. Choose how to continue or get details to share with support.'}
        </p>
      ) : null}
      {cold ? (
        <>
          <p>
            {restart
              ? 'Quit and reopen the app to inspect the records and choose what to do. Writes are paused until restart.'
              : complete
                ? 'The selected recovery decisions finished.'
                : cold.reason
                  ? w5RecoveryGuidance(cold.reason)
                  : cold.canRecover
                    ? 'Some changes to workspace records are blocked. Restart for recovery to inspect those records and choose what to do.'
                    : canRecover
                      ? 'Some workspace changes need attention. Recovery at startup is not available for these changes.'
                      : 'Some workspace changes need attention. Check them in the app on the computer that holds them.'}
          </p>
          {!complete &&
            cold.canRecover &&
            cold.state !== 'refused' &&
            cold.reason !== 'platform-unsupported' && (
              <p>{W5_RECOVERY_QUIT_ALL_GUIDANCE}</p>
            )}
          {!canRecover && cold.canRecover && !restart && !complete && (
            <p>
              Recover workspace records in the app on the computer that holds
              them. This step cannot run from Remote control.
            </p>
          )}
          {entries.length > 0 && (
            <p data-testid="w5-recovery-details-count">
              {w5RecoveryDetailsCount(entries.length)}
            </p>
          )}
        </>
      ) : null}
    </ToastCardNotice>
  );
}
