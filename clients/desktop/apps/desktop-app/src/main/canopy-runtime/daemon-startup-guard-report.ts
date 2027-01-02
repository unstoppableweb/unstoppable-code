import type { CanopyStartupGuardRecovery } from '@canopy/core-transport/node';

export function reportStartupGuardRecoveredLazily(
  recovery: CanopyStartupGuardRecovery,
): void {
  if (typeof process.versions.electron !== 'string') return;
  import('./daemon-startup-guard-telemetry')
    .then(({ reportStartupGuardRecovered }) => {
      reportStartupGuardRecovered(recovery);
    })
    .catch(() => {});
}
