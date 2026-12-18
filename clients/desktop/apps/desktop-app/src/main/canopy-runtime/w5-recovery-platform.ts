import type { PlatformServices } from '@canopy/core-runtime';
import {
  createPlatformEndpointServices,
  hostPlatformOperatingSystem,
  hostPlatformServices,
} from '@canopy/core-platform';

export interface W5RecoveryPlatform {
  readonly platform: PlatformServices;
  /** win32 only: the owned-child addon the daemon host selects. */
  readonly ownedChildPath?: string;
}

/**
 * Platform services for W5 recovery's waits, peer checks and launch. On win32
 * process inspection needs the daemon host's helper, or every peer, this
 * process included, reads as unverifiable (CAN-10396).
 */
export async function getW5RecoveryPlatform(): Promise<W5RecoveryPlatform> {
  const os = hostPlatformOperatingSystem();
  if (os !== 'win32')
    return {
      platform: hostPlatformServices(createPlatformEndpointServices(os)),
    };
  // Lazy: keeps Electron's daemon host graph off POSIX and plain-Node hosts.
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
