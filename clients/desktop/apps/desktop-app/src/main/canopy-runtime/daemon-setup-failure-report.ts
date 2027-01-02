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
      operation ??
      (reason === 'start_failed' && error instanceof CanopyClientError
        ? error.payload.kind
        : undefined),
    guardHolder && `holder_${guardHolder}`,
    exitCode === undefined ? undefined : `exit_${exitCode}`,
    signal,
    errno,
    timeoutPhase && `setup_${timeoutPhase}`,
  ]
    .filter((token) => token !== undefined)
    .join('.');
}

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
  } catch {}
}

const reportedConnectionSources = new Set<string>();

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

export function noteDaemonConnectionLeaseActive(): void {
  reportedConnectionSources.clear();
}
