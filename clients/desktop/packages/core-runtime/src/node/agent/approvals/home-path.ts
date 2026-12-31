import type { PlatformOperatingSystem } from '../../../platform/platform-services';

export function isHomePath(
  path: string,
  os: PlatformOperatingSystem | null | undefined,
): boolean {
  return (
    path === '~' ||
    path.startsWith('~/') ||
    (os === 'win32' && path.startsWith('~\\'))
  );
}
