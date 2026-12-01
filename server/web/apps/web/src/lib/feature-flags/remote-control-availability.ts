import 'server-only';
import { readDeviceRelayConfig } from '@/lib/device-relay/config';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';
import type { BrowserFeatureFlagUser } from './context';

/**
 * Whether this deployment offers Remote Control: direct over the device
 * relay, so a configured relay. No relay means no Remote Control (CAN-5986).
 * Entitlement is not part of it: the relay token route answers
 * `entitlement_denied`, which the page shows as the upgrade state when
 * billing is on (CAN-5985).
 */
export function isRemoteControlAvailable(): boolean {
  return readDeviceRelayConfig() !== null;
}

/**
 * {@link isRemoteControlAvailable} and the account's Remote Control
 * entitlement, which fails open while billing is off.
 */
export async function isRemoteControlAvailableAndEntitledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return (
    isRemoteControlAvailable() &&
    (await isRemoteControlEntitledForBrowserUser(user))
  );
}
