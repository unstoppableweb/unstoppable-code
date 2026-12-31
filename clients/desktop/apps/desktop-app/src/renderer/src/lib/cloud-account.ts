import { allowsCloudAccount, allowsTelemetrySharing } from '@canopy/app-core';
import { useOptionalCanopyClient } from '@canopy/app-state';

export function useCloudAccountAvailable(): boolean {
  const client = useOptionalCanopyClient();
  return client === null || allowsCloudAccount(client.capabilities);
}

export function useTelemetrySharingAvailable(): boolean {
  const client = useOptionalCanopyClient();
  return client === null || allowsTelemetrySharing(client.capabilities);
}
