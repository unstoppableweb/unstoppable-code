'use client';
import { useState, type JSX } from 'react';
import type {
  BackgroundServiceStatus,
  W5RecoveryStatus,
} from '@canopy/protocol/remote-control/shell';
import {
  BACKGROUND_SERVICE_COPY_DIAGNOSTICS_LABEL,
  BACKGROUND_SERVICE_IT_HELP_LABEL,
  BACKGROUND_SERVICE_RESTART_LABEL,
  BACKGROUND_SERVICE_RESTARTING_LABEL,
  STARTUP_BACKUP_NOTICE_TITLE,
  STARTUP_BACKUP_NOTICE_MESSAGE,
  STARTUP_BACKUP_NOTICE_DISMISS_LABEL,
  SETTINGS_HELD_MESSAGE,
  SETTINGS_HELD_NOTICE_DISMISS_LABEL,
  SETTINGS_HELD_NOTICE_MESSAGE,
  SETTINGS_HELD_NOTICE_TITLE,
  OPERATION_TRACKING_LOST_MESSAGE,
  OPERATION_TRACKING_LOST_NOTICE_DISMISS_LABEL,
  OPERATION_TRACKING_LOST_NOTICE_MESSAGE,
  OPERATION_TRACKING_LOST_NOTICE_TITLE,
  OWN_LOGIN_NOTICE_DISMISS_LABEL,
  OWN_LOGIN_NOTICE_ELSEWHERE_MESSAGE,
  OWN_LOGIN_NOTICE_ELSEWHERE_TITLE,
  OWN_LOGIN_NOTICE_MESSAGE,
  OWN_LOGIN_NOTICE_TITLE,
  SERVICE_CHATS_UNAVAILABLE_TITLE,
  SERVICE_CHATS_UNAVAILABLE_MESSAGE,
  SERVICE_CHATS_UNAVAILABLE_ELSEWHERE_MESSAGE,
  backgroundServiceCopyAction,
  backgroundServiceDiagnostics,
  backgroundServiceRetryHelps,
  backgroundServiceUnavailableCopy,
} from '../lib/background-service-copy';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { useDelayedFlag } from '../lib/useDelayedFlag';
import { CopyButton } from '../primitives/CopyButton';
import { InlineCode } from '../primitives/InlineCode';
import { Button } from '../primitives/Button';
import { TextLink } from '../primitives/TextLink';
import { ToastCardNotice } from '../primitives/ToastNotice';
import { TRY_AGAIN_LABEL, TRYING_AGAIN_LABEL } from '../primitives/useRetry';

export interface BackgroundServiceNoticeProps {
  /** The owning computer's health and independent startup-backup advisory. */
  readonly status?: BackgroundServiceStatus;
  /** The host's branded repair command, for `endpoint_repair_required`. */
  readonly repairCommand?: string;
  /**
   * This computer's data folder, for `data_folder_shared`: local text the
   * host supplies, never part of the status Portal receives.
   */
  readonly dataFolder?: string;
  /**
   * For `security_policy_blocked`: what IT needs to write an allow rule
   * (paths, signing identity, the observed error). Local text the host
   * supplies, never part of the status Portal receives. With it, Copy
   * details for IT replaces Copy diagnostics and includes them.
   */
  readonly itDetails?: string;
  /** For `security_policy_blocked`: the page that tells IT what to allow. */
  readonly helpUrl?: string;
  /** Opens `helpUrl` where the host opens links; defaults to the anchor. */
  readonly onOpenHelp?: (url: string) => void;
  /**
   * Try again, where this host can run it. Without it, the copy points to
   * the app on the computer that runs the service.
   */
  readonly onRetry?: () => Promise<unknown>;
  /** Restart app; resolves whether the restart was scheduled. */
  readonly onRestart?: () => Promise<boolean>;
  /** Workspace recovery status, summarized in Copy diagnostics. */
  readonly recovery?: W5RecoveryStatus;
  /** Host clipboard writer; defaults to the browser clipboard. */
  readonly writeClipboard?: (text: string) => Promise<boolean>;
}

/**
 * The background service notice (CAN-5541, CAN-7061), the same on desktop
 * and Portal: the failure, the action that applies where the person is (Try
 * again, or Restart app after a degraded startup handoff) and Copy
 * diagnostics. A closed notice stays closed until the service is reached
 * and lost again. Settings changes kept for the service (CAN-8237) add a
 * line to an outage, or show on their own while the service is reached.
 * Operation tracking recovery (CAN-9518) does the same. A service that
 * answers with its computer's own Claude login says so (CAN-10760).
 */
export function BackgroundServiceNotice(
  props: BackgroundServiceNoticeProps,
): JSX.Element {
  return (
    <>
      <BackgroundServiceUnavailableNotice {...props} />
      <StartupBackupNotice {...props} />
      <SettingsHeldNotice {...props} />
      <OperationTrackingLostNotice {...props} />
      <OwnLoginNotice {...props} />
    </>
  );
}

function StartupBackupNotice({
  status,
  recovery,
  onRetry,
  writeClipboard,
}: BackgroundServiceNoticeProps): JSX.Element | null {
  const [closed, setClosed] = useState(false);
  // An actual outage takes priority; never describe an unavailable service as healthy.
  if (closed || status?.state !== 'ok' || status.backupWarning === undefined)
    return null;
  return (
    <ToastCardNotice
      intent="attention"
      title={STARTUP_BACKUP_NOTICE_TITLE}
      onDismiss={() => setClosed(true)}
      dismissLabel={STARTUP_BACKUP_NOTICE_DISMISS_LABEL}
      data-testid="startup-backup-notice"
      actions={
        <CopyButton
          value={backgroundServiceDiagnostics({
            status,
            recovery,
            place: onRetry === undefined ? 'remote-control' : 'this-computer',
          })}
          label={BACKGROUND_SERVICE_COPY_DIAGNOSTICS_LABEL}
          variant="secondary"
          // The toast's 28px action row, like the buttons beside it.
          size="sm"
          dataTestId="startup-backup-notice-copy-diagnostics"
          {...(writeClipboard === undefined ? {} : { write: writeClipboard })}
        />
      }
    >
      <p>{STARTUP_BACKUP_NOTICE_MESSAGE}</p>
    </ToastCardNotice>
  );
}

// Outlasts the drain that follows a reach, which would otherwise flash it.
const SETTINGS_HELD_NOTICE_DELAY_MS = 3_000;

/**
 * Reached but not saving settings yet, as while an earlier version's service
 * is still running after an update: the app waits for it on its own.
 */
function SettingsHeldNotice({
  status,
  recovery,
  onRetry,
  writeClipboard,
}: BackgroundServiceNoticeProps): JSX.Element | null {
  const [closed, setClosed] = useState(false);
  const held = status?.settingsHeld === true;
  // An outage says it in its own notice; `reconnecting` stays hidden.
  const waiting = useDelayedFlag(
    held && status.state === 'ok',
    SETTINGS_HELD_NOTICE_DELAY_MS,
  );
  // Saved: the next held change shows again. A restart alone keeps it closed.
  if (!held && closed) setClosed(false);
  if (closed || !waiting) return null;
  return (
    <ToastCardNotice
      intent="neutral"
      title={SETTINGS_HELD_NOTICE_TITLE}
      onDismiss={() => setClosed(true)}
      dismissLabel={SETTINGS_HELD_NOTICE_DISMISS_LABEL}
      data-testid="settings-held-notice"
      actions={
        <CopyButton
          value={backgroundServiceDiagnostics({
            status,
            recovery,
            place: onRetry === undefined ? 'remote-control' : 'this-computer',
          })}
          label={BACKGROUND_SERVICE_COPY_DIAGNOSTICS_LABEL}
          variant="secondary"
          // The toast's 28px action row, like the buttons beside it.
          size="sm"
          dataTestId="settings-held-notice-copy-diagnostics"
          {...(writeClipboard === undefined ? {} : { write: writeClipboard })}
        />
      }
    >
      <p>{SETTINGS_HELD_NOTICE_MESSAGE}</p>
    </ToastCardNotice>
  );
}

// Outlasts a quick re-registration so a brief flap never shows the notice.
const OPERATION_TRACKING_LOST_NOTICE_DELAY_MS = 3_000;

/**
 * Reached, or reconnecting, while the operation ledger's event stream
 * recovers on its own (CAN-9518): scheduled automations and new runs may not
 * start until it does. The delay measures the advisory, not the transport,
 * so a stream that is still stabilizing can show it after a quick reconnect.
 */
function OperationTrackingLostNotice({
  status,
  recovery,
  onRetry,
  writeClipboard,
}: BackgroundServiceNoticeProps): JSX.Element | null {
  const [closed, setClosed] = useState(false);
  const lost = status?.operationTrackingLost === true;
  const waiting = useDelayedFlag(lost, OPERATION_TRACKING_LOST_NOTICE_DELAY_MS);
  // Restored: the next loss is a new episode and shows again.
  if (!lost && closed) setClosed(false);
  // An outage says it in its own notice, beside its own controls.
  if (closed || !waiting || status?.state === 'unavailable') return null;
  return (
    <ToastCardNotice
      intent="attention"
      title={OPERATION_TRACKING_LOST_NOTICE_TITLE}
      onDismiss={() => setClosed(true)}
      dismissLabel={OPERATION_TRACKING_LOST_NOTICE_DISMISS_LABEL}
      data-testid="operation-tracking-lost-notice"
      actions={
        <CopyButton
          value={backgroundServiceDiagnostics({
            status,
            recovery,
            place: onRetry === undefined ? 'remote-control' : 'this-computer',
          })}
          label={BACKGROUND_SERVICE_COPY_DIAGNOSTICS_LABEL}
          variant="secondary"
          // The toast's 28px action row, like the buttons beside it.
          size="sm"
          dataTestId="operation-tracking-lost-notice-copy-diagnostics"
          {...(writeClipboard === undefined ? {} : { write: writeClipboard })}
        />
      }
    >
      <p>{OPERATION_TRACKING_LOST_NOTICE_MESSAGE}</p>
    </ToastCardNotice>
  );
}

/**
 * A service hosting chats independently of the app (CAN-10760).
 * Its ability to serve Claude turns depends on the host platform.
 */
function OwnLoginNotice({
  status,
  onRetry,
}: BackgroundServiceNoticeProps): JSX.Element | null {
  // The same daemon keeps its ID across an outage. Older hosts without
  // an ID can keep a dismissal only while the notice is continuous.
  const [dismissed, setDismissed] = useState<string | null>(null);
  const unavailable = status?.serviceChatsUnavailable === true;
  const own = status?.ownLogin === true || unavailable;
  const noticeId = status?.chatNoticeId ?? '';
  if (!own && dismissed === '') setDismissed(null);
  if (!own || status?.state !== 'ok' || dismissed === noticeId) return null;
  const elsewhere = onRetry === undefined;
  return (
    <ToastCardNotice
      intent="neutral"
      title={
        unavailable
          ? SERVICE_CHATS_UNAVAILABLE_TITLE
          : elsewhere
            ? OWN_LOGIN_NOTICE_ELSEWHERE_TITLE
            : OWN_LOGIN_NOTICE_TITLE
      }
      onDismiss={() => setDismissed(noticeId)}
      dismissLabel={
        unavailable
          ? 'Dismiss Claude chat notice'
          : OWN_LOGIN_NOTICE_DISMISS_LABEL
      }
      data-testid="own-login-notice"
    >
      <p>
        {unavailable
          ? elsewhere
            ? SERVICE_CHATS_UNAVAILABLE_ELSEWHERE_MESSAGE
            : SERVICE_CHATS_UNAVAILABLE_MESSAGE
          : elsewhere
            ? OWN_LOGIN_NOTICE_ELSEWHERE_MESSAGE
            : OWN_LOGIN_NOTICE_MESSAGE}
      </p>
    </ToastCardNotice>
  );
}

function BackgroundServiceUnavailableNotice({
  status,
  repairCommand,
  dataFolder,
  itDetails,
  helpUrl,
  onOpenHelp,
  onRetry,
  onRestart,
  recovery,
  writeClipboard,
}: BackgroundServiceNoticeProps): JSX.Element | null {
  const [closed, setClosed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartUnavailable, setRestartUnavailable] = useState(false);
  const unavailable = status?.state === 'unavailable';
  // Reached again: a later loss shows its notice even if this one was closed.
  if (!unavailable && closed) setClosed(false);
  if (!unavailable || closed) return null;
  const restartApp = status.recovery === 'restart_app';
  const action = restartApp ? onRestart : onRetry;
  const elsewhere = action === undefined;
  const dataFolderShared = status.reason === 'data_folder_shared';
  const retryable = backgroundServiceRetryHelps(status);
  const securityPolicyBlocked = status.reason === 'security_policy_blocked';
  const includesRepairCommand =
    status.reason === 'endpoint_repair_required' && repairCommand !== undefined;
  const copy = backgroundServiceUnavailableCopy(status, {
    restartUnavailable,
    elsewhere,
    ...(repairCommand !== undefined && { repairCommand }),
  });
  const copyAction = backgroundServiceCopyAction({
    status,
    ...(recovery && { recovery }),
    place: elsewhere ? 'remote-control' : 'this-computer',
    ...(itDetails !== undefined && { itDetails }),
  });
  const retry = (): void => {
    if (!onRetry || retrying) return;
    setRetrying(true);
    void onRetry()
      .catch(() => undefined)
      .finally(() => setRetrying(false));
  };
  const restart = (): void => {
    if (!onRestart || restarting) return;
    setRestarting(true);
    void onRestart()
      .then(
        (scheduled) => {
          if (!scheduled) setRestartUnavailable(true);
        },
        () => setRestartUnavailable(true),
      )
      .finally(() => setRestarting(false));
  };
  return (
    <ToastCardNotice
      intent="attention"
      title={copy.title}
      onDismiss={() => setClosed(true)}
      dismissLabel="Dismiss background service notice"
      data-testid="background-service-notice"
      actions={
        <>
          <CopyButton
            value={copyAction.value}
            label={copyAction.label}
            variant="secondary"
            // The toast's 28px action row, like the buttons beside it.
            size="sm"
            dataTestId={
              copyAction.forIt
                ? 'background-service-notice-copy-it-details'
                : 'background-service-notice-copy-diagnostics'
            }
            {...(writeClipboard === undefined ? {} : { write: writeClipboard })}
          />
          {restartApp && onRestart ? (
            <Button
              variant="primary"
              size="sm"
              loading={restarting}
              loadingLabel={BACKGROUND_SERVICE_RESTARTING_LABEL}
              loadingSpinnerOnly
              busyAppearance="preserved"
              onClick={restart}
              data-testid="background-service-notice-restart"
            >
              {BACKGROUND_SERVICE_RESTART_LABEL}
            </Button>
          ) : null}
          {!restartApp && retryable && onRetry ? (
            <Button
              variant="primary"
              size="sm"
              loading={retrying || status.retry === 'running'}
              loadingLabel={TRYING_AGAIN_LABEL}
              loadingSpinnerOnly
              busyAppearance="preserved"
              onClick={retry}
              data-testid="background-service-notice-retry"
            >
              {TRY_AGAIN_LABEL}
            </Button>
          ) : null}
        </>
      }
    >
      {/* The repair command is one token; it wraps instead of running under the actions. */}
      <p
        className={
          includesRepairCommand
            ? `break-words ${REPLAY_BLOCK_CLASS}`
            : 'break-words'
        }
      >
        {copy.message}
      </p>
      {dataFolderShared && !elsewhere && dataFolder ? (
        // The path names the account; replay records a placeholder.
        <p
          className={`break-all ${REPLAY_BLOCK_CLASS}`}
          data-testid="background-service-notice-data-folder"
        >
          <InlineCode>{dataFolder}</InlineCode>
        </p>
      ) : null}
      {securityPolicyBlocked && helpUrl ? (
        <p>
          <TextLink
            href={helpUrl}
            variant="inline"
            target="_blank"
            rel="noreferrer"
            data-testid="background-service-notice-it-help"
            {...(onOpenHelp && {
              onClick: (event): void => {
                event.preventDefault();
                onOpenHelp(helpUrl);
              },
            })}
          >
            {BACKGROUND_SERVICE_IT_HELP_LABEL}
          </TextLink>
        </p>
      ) : null}
      {/* The outage's own copy and action say what to do next. */}
      {status.settingsHeld ? (
        <p data-testid="background-service-notice-settings-held">
          {SETTINGS_HELD_MESSAGE}
        </p>
      ) : null}
      {status.operationTrackingLost ? (
        <p data-testid="background-service-notice-operation-tracking-lost">
          {OPERATION_TRACKING_LOST_MESSAGE}
        </p>
      ) : null}
    </ToastCardNotice>
  );
}
