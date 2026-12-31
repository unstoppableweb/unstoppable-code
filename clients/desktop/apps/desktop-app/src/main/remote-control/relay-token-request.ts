import {
  isDeviceRelayInstallId,
  type DeviceRelayTokenRequest,
} from '@canopy/protocol/device-relay';

async function readInstallIdOrNull(
  readInstallId: () => Promise<string>,
): Promise<string | null> {
  try {
    return await readInstallId();
  } catch {
    return null;
  }
}

export async function buildRelayTokenRequest(
  deviceId: string,
  readInstallId: () => Promise<string>,
): Promise<DeviceRelayTokenRequest> {
  const installId = await readInstallIdOrNull(readInstallId);
  return isDeviceRelayInstallId(installId)
    ? { deviceId, installId: installId.toLowerCase() }
    : { deviceId };
}
