'use client';
import type { JSX } from 'react';
import type { W5RecoveryStatus } from '@canopy/protocol/remote-control/shell';
import {
  w5RecoveryGuidance,
  W5_RECOVERY_QUIT_ALL_GUIDANCE,
} from '../lib/w5-recovery-copy';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import {
  BackgroundServiceNotice,
  type BackgroundServiceNoticeProps,
} from './BackgroundServiceNotice';
import { Button } from '../primitives/Button';
import { ToastCardNotice } from '../primitives/ToastNotice';

export interface W5RecoveryNoticeProps {
  readonly status?: W5RecoveryStatus;
  /** Cold notice visibility is UI policy owned by the feature host. */
  readonly dismissed?: boolean;
  readonly onDismiss?: () => void;
  /**
   * The background service failure behind blocked changes (CAN-7061),
   * shown as its own notice above this one; `recovery` is this `status`.
   */
  readonly service?: Omit<BackgroundServiceNoticeProps, 'recovery'>;
  /** Live archive review does not grant access to cold workspace recovery. */
  readonly archiveRecovery?: {
    readonly unavailable: boolean;
    readonly cleanupOnly?: boolean;
    /**
     * Review lists the records without any recovery action (CAN-7439), so
     * the copy names no action the reader can take here. It means the
     * actions run on another computer: the copy names "the connected
     * computer", so set it only for a remote controller.
     */
    readonly readOnly?: boolean;
    readonly onReview: () => void;
    readonly onDismiss?: () => void;
  };
  /** Host capability, independent from the target desktop's status. Default-deny. */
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
        archiveRecovery || (canRecover && cold?.canRecover && onRecover) ? (
          <>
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
              ? // Read only (CAN-7439): the actions run on the computer itself.
                'Some archives on the connected computer need recovery or cleanup. Review them here, then finish on that computer.'
              : archiveRecovery.cleanupOnly
                ? 'The archives finished. Leftover saved change data still needs cleanup.'
                : 'Some archives need recovery or cleanup. Choose how to continue or get details to share with support.'}
        </p>
      ) : null}
      {cold ? (
        <>
          {/* Native dialogs keep generic restart copy; running notices need a
              target. Older desktops report no target to a remote viewer. */}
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
          {cold.entries.length > 0 && (
            <ul className={REPLAY_BLOCK_CLASS}>
              {cold.entries.slice(0, 5).map((entry) => (
                <li key={entry.id}>
                  {entry.operation}: {entry.detail.slice(0, 160)}
                </li>
              ))}
            </ul>
          )}
          {cold.entries.length > 5 && (
            <p>More changes are included in the recovery diagnosis.</p>
          )}
        </>
      ) : null}
    </ToastCardNotice>
  );
}
