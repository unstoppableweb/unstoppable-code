import type { PlatformOperatingSystem } from '@canopy/core-runtime';

export function hostOperatingSystem(): PlatformOperatingSystem | null {
  const platform = process.platform;
  if (platform === 'linux' || platform === 'darwin' || platform === 'win32') {
    return platform;
  }
  return null;
}
