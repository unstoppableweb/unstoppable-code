import type { LaunchAtLoginStatus } from '@canopy/desktop-shared/types';

export function launchAtLoginRendererPlatform(): LaunchAtLoginStatus['platform'] {
  const platform = typeof window !== 'undefined' ? window.platform : undefined;
  return platform === 'darwin' || platform === 'win32' ? platform : 'linux';
}
