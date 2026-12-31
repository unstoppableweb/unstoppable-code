import type { PlatformOperatingSystem } from './platform-services';

export function isPlatformOperatingSystem(
  value: unknown,
): value is PlatformOperatingSystem {
  return value === 'darwin' || value === 'win32' || value === 'linux';
}
