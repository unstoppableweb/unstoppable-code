import { hostPlatformOperatingSystem } from '@canopy/core-platform';
export function isRunWithSecretsSupported(): boolean {
  return hostPlatformOperatingSystem() !== 'win32';
}
