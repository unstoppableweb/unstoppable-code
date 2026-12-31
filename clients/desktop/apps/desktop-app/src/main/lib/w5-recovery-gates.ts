import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { isW5DaemonFlipCompiled } from './w5-flip-gate';

export function isW5RecoveryEntryEnabled(): boolean {
  return true;
}

export const DAEMON_W5_RECOVERY_PLATFORMS = {
  darwin: true,
  linux: true,
  win32: true,
} as const;

export function isW5RecoveryAvailable(): boolean {
  const os = hostPlatformOperatingSystem();
  return (
    DAEMON_W5_RECOVERY_PLATFORMS[os] &&
    isW5RecoveryEntryEnabled() &&
    isW5DaemonFlipCompiled()
  );
}

export function isW5ReservationReleaseQualified(): boolean {
  return false;
}
