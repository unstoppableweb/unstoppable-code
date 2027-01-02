import type { ShutdownReport } from '@canopy/core-runtime';
import { CanopyEndpointRepairRequiredError } from '@canopy/core-runtime/node';
import {
  CANOPY_DAEMON_EXIT_APP_SETUP_REQUIRED,
  CANOPY_DAEMON_EXIT_BUILD_STORAGE_REFUSED,
  CANOPY_DAEMON_EXIT_ENDPOINT_REPAIR_REQUIRED,
  CANOPY_DAEMON_EXIT_LOCAL_IDENTITY_ERROR,
  CANOPY_DAEMON_EXIT_RECORDS_BACKUP_FAILED,
  CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT,
  canopyDaemonDataFolderExitCode,
} from '@canopy/core-transport/node';
import { BuildStorageStartupRefused } from '@canopy/core-runtime/node/build-storage-startup';
import { W5MaintenanceRefusedError } from '@canopy/core-runtime/node/w5/maintenance-types';
import {
  W5CommitLogStartupTimeoutError,
  W5DataFolderRefusedError,
} from '@canopy/core-runtime/node/w5/commit-log-host';
import { w5RecoveryRefusalExitCode } from '@canopy/core-transport';
import { LocalAuthorityIdentityError } from '@canopy/core-platform';
import {
  AppSetupRequiredError,
  RecordsBackupFailedError,
} from './service-root-errors';
import type { DaemonOutcome } from './lifetime';

export function publicErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return 'Daemon failed.';
  if ('syscall' in error)
    return 'code' in error && typeof error.code === 'string'
      ? `Daemon failed: ${error.code}.`
      : 'Daemon failed.';
  return Object.getPrototypeOf(error) === Error.prototype
    ? error.message
    : 'Daemon failed.';
}

export function shutdownOutcome({ phases }: ShutdownReport): DaemonOutcome {
  const failed = phases
    .filter(({ status }) => status !== 'completed')
    .map(
      ({ id, name, status, elapsedMs }) =>
        `${id} (${name} ${status} after ${Math.round(elapsedMs)} ms)`,
    );
  return failed.length > 0
    ? {
        code: 1,
        message: `Shutdown phases did not complete: ${failed.join(', ')}`,
      }
    : { code: 0, message: '' };
}

export function failureOutcome(error: unknown): DaemonOutcome {
  return {
    code:
      error instanceof CanopyEndpointRepairRequiredError
        ? CANOPY_DAEMON_EXIT_ENDPOINT_REPAIR_REQUIRED
        : error instanceof W5DataFolderRefusedError
          ? canopyDaemonDataFolderExitCode(error.evidence)
          : error instanceof W5MaintenanceRefusedError
            ? (w5RecoveryRefusalExitCode(error.reason) ?? 1)
            : error instanceof AppSetupRequiredError
              ? CANOPY_DAEMON_EXIT_APP_SETUP_REQUIRED
              : error instanceof RecordsBackupFailedError
                ? CANOPY_DAEMON_EXIT_RECORDS_BACKUP_FAILED
                : error instanceof W5CommitLogStartupTimeoutError
                  ? CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT
                  : error instanceof BuildStorageStartupRefused
                    ? CANOPY_DAEMON_EXIT_BUILD_STORAGE_REFUSED
                    : error instanceof LocalAuthorityIdentityError
                      ? CANOPY_DAEMON_EXIT_LOCAL_IDENTITY_ERROR
                      : 1,
    message:
      error instanceof LocalAuthorityIdentityError ||
      error instanceof CanopyEndpointRepairRequiredError ||
      error instanceof W5DataFolderRefusedError ||
      error instanceof W5CommitLogStartupTimeoutError ||
      error instanceof AppSetupRequiredError ||
      error instanceof RecordsBackupFailedError ||
      error instanceof BuildStorageStartupRefused
        ? error.message
        : publicErrorMessage(error),
  };
}
