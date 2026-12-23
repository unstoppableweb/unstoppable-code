import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { CanopyClientError } from '@canopy/core-client';
import {
  canopyDaemonRefusal,
  canopyLaunchDetails,
} from '@canopy/core-client/node';
import { LocalAuthorityIdentityError } from '@canopy/core-platform';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import { createAppError } from '@canopy/protocol/app-errors';
import type { ElectronDaemonSetupPhase } from './electron-daemon-connection';

/**
 * The allowlisted app-error source for a failed daemon setup:
 * `daemon.<reason>[.<refusal | claim cause | privacy cause | endpoint recovery
 * refusal | native stage | root cause | launch step | error kind>]
 * [.holder_<guard holder>][.exit_<n>][.<SIGNAL>][.<ERRNO>]
 * [.setup_<timeout phase>]`. Every token is a closed value, so no message,
 * path, SID or native diagnostic can reach telemetry.
 */
export function daemonSetupFailureSource(
  error: unknown,
  reason: BackgroundServiceUnreachableReason,
  timeoutPhase?: ElectronDaemonSetupPhase,
): string {
  const {
    errno,
    exitCode,
    signal,
    nativeStage,
    cause,
    guardHolder,
    privacy,
    recovery,
    operation,
  } = canopyLaunchDetails(error);
  const rootCause =
    error instanceof LocalAuthorityIdentityError ? error.rootCause : undefined;
  return [
    'daemon',
    reason,
    canopyDaemonRefusal(error) ??
      cause ??
      privacy ??
      recovery ??
      nativeStage ??
      rootCause ??
      // The step that failed, such as `read_token` or `pre_spawn`.
      operation ??
      // No step either, as for a refused handshake: its kind tells a
      // malformed reply (`internal`) from a rejected or incompatible client.
      (reason === 'start_failed' && error instanceof CanopyClientError
        ? error.payload.kind
        : undefined),
    // CAN-8679: separates a live or uninspectable holder from a legacy strand.
    guardHolder && `holder_${guardHolder}`,
    exitCode === undefined ? undefined : `exit_${exitCode}`,
    signal,
    errno,
    timeoutPhase && `setup_${timeoutPhase}`,
  ]
    .filter((token) => token !== undefined)
    .join('.');
}

/** Reports why the daemon could not be reached; only the closed source leaves. */
export function reportDaemonSetupFailure(
  error: unknown,
  reason: BackgroundServiceUnreachableReason,
  timeoutPhase?: ElectronDaemonSetupPhase,
): void {
  try {
    reportMainAppError(
      createAppError('external.service_unavailable', {
        source: daemonSetupFailureSource(error, reason, timeoutPhase),
      }),
    );
  } catch {
    // Reporting never changes the failure the caller handles.
  }
}

/** Connection setup failure sources reported since a lease was last active. */
const reportedConnectionSources = new Set<string>();

/**
 * CAN-10106: a connection setup failure, reported once per source until a
 * lease is active again. Automatic retries against a stalled daemon then send
 * one report for each way it fails, not one every few minutes.
 */
export function reportDaemonConnectionSetupFailure(
  error: unknown,
  reason: BackgroundServiceUnreachableReason,
  timeoutPhase?: ElectronDaemonSetupPhase,
): void {
  let source: string;
  try {
    source = daemonSetupFailureSource(error, reason, timeoutPhase);
  } catch {
    return;
  }
  if (reportedConnectionSources.has(source)) return;
  reportedConnectionSources.add(source);
  reportDaemonSetupFailure(error, reason, timeoutPhase);
}

/** A lease is active: the next failure of any source is new again. */
export function noteDaemonConnectionLeaseActive(): void {
  reportedConnectionSources.clear();
}
