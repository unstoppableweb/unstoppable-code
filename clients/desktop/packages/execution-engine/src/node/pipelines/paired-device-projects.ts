import {
  createPlatformEndpointServices,
  hostPlatformOperatingSystem,
  hostPlatformServices,
} from '@canopy/core-platform';
import type { PairedDeviceProjects } from '@canopy/core-runtime/node/automation/paired-schedule';

export function savedPairedDeviceProjects(
  dataRoot: string,
): PairedDeviceProjects {
  return async (deviceId) => {
    const { createRemoteControlHostStore, remoteDeviceProjects } =
      await import('@canopy/core-runtime/node/remote-control-host/store');
    const { os, secureFiles } = hostPlatformServices(
      createPlatformEndpointServices(hostPlatformOperatingSystem()),
    );
    const store = createRemoteControlHostStore({ dataRoot, secureFiles, os });
    return remoteDeviceProjects(store, deviceId);
  };
}
