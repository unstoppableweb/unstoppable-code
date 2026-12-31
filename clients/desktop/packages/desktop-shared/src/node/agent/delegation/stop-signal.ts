import { hostPlatformOperatingSystem } from '@canopy/core-platform';

export function delegationStopSignal(
  platform: NodeJS.Platform = hostPlatformOperatingSystem(),
): NodeJS.Signals {
  return platform === 'win32' ? 'SIGKILL' : 'SIGTERM';
}
