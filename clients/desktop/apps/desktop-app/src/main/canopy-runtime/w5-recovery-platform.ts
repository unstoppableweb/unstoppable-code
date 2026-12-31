import type { PlatformServices } from '@canopy/core-runtime';
import {
  createPlatformEndpointServices,
  hostPlatformOperatingSystem,
  hostPlatformServices,
} from '@canopy/core-platform';

export interface W5RecoveryPlatform {
  readonly platform: PlatformServices;
  readonly ownedChildPath?: string;
}

export async function getW5RecoveryPlatform(): Promise<W5RecoveryPlatform> {
  const os = hostPlatformOperatingSystem();
  if (os !== 'win32')
    return {
      platform: hostPlatformServices(createPlatformEndpointServices(os)),
    };
  const { selectOwnedChildNativePath, selectWindowsProcessPath } =
    await import('./electron-daemon-host');
  const windowsProcessPath = selectWindowsProcessPath({});
  const ownedChildPath = selectOwnedChildNativePath({});
  return {
    platform: hostPlatformServices(createPlatformEndpointServices(os), {
      ...(windowsProcessPath && { windowsProcessPath }),
      ...(ownedChildPath !== undefined && { ownedChildPath }),
    }),
    ...(ownedChildPath !== undefined && { ownedChildPath }),
  };
}
