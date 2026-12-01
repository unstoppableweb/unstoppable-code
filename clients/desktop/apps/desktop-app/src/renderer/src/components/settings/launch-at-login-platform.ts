import type { LaunchAtLoginStatus } from '@canopy/desktop-shared/types';

/**
 * The platform launch at login is decided for before main's status arrives:
 * this window's, with anything but macOS and Windows read as Linux, where
 * the app cannot register itself and the row is not shown.
 */
export function launchAtLoginRendererPlatform(): LaunchAtLoginStatus['platform'] {
  const platform = typeof window !== 'undefined' ? window.platform : undefined;
  return platform === 'darwin' || platform === 'win32' ? platform : 'linux';
}
