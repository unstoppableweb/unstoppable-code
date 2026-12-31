import 'server-only';
import { readDeviceRelayConfig } from '@/lib/device-relay/config';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';
import type { BrowserFeatureFlagUser } from './context';

export function isRemoteControlAvailable(): boolean {
  return readDeviceRelayConfig() !== null;
}

export async function isRemoteControlAvailableAndEntitledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return (
    isRemoteControlAvailable() &&
    (await isRemoteControlEntitledForBrowserUser(user))
  );
}
