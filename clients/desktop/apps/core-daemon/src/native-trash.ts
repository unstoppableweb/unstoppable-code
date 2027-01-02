import { createNativeTrashServices } from '@canopy/core-platform/trash';
import type {
  PlatformOperatingSystem,
  PlatformTrashServices,
} from '@canopy/core-runtime';
import { daemonOwnedChildAddon, type DaemonLocation } from './companion-paths';

export function createDaemonTrashServices(
  os: PlatformOperatingSystem,
  location?: DaemonLocation,
): PlatformTrashServices {
  const ownedChildPath = daemonOwnedChildAddon(os, location);
  return createNativeTrashServices(os, {
    ...(ownedChildPath !== undefined && { ownedChildPath }),
  });
}
