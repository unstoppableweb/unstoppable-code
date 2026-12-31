import type { CanopyStartupGuardRecovery } from '@canopy/core-transport/node';

/**
 * `onGuardRecovered` for maintenance compositions that also run as plain Node
 * (the internal-root-migration operator and the CAN-4498 golden's children).
 * The telemetry module imports `electron`, whose dev entry prints a download
 * notice to stdout, and downloads, when its binary is missing: that corrupts
 * those processes' JSON output. Plain Node never installs the capture gate,
 * so there is nothing to report to; under Electron it loads on a recovery.
 */
export function reportStartupGuardRecoveredLazily(
  recovery: CanopyStartupGuardRecovery,
): void {
  if (typeof process.versions.electron !== 'string') return;
  import('./daemon-startup-guard-telemetry')
    .then(({ reportStartupGuardRecovered }) => {
      reportStartupGuardRecovered(recovery);
    })
    .catch(() => {
      // Telemetry never affects startup.
    });
}
