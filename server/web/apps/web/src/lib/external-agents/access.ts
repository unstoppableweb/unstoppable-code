import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import {
  isMcpServerEnabledForBrowserUser,
  isMcpServerEnabledForEnvironment,
} from '@/lib/feature-flags/mcp-server';

/** Both the global server gate and the signed-in person's rollout gate apply. */
export async function externalAgentsEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  if (!(await isMcpServerEnabledForEnvironment())) return false;
  return isMcpServerEnabledForBrowserUser(user);
}

/**
 * Whether hosted agents can pair this person's computers over the direct
 * Remote Control protocol (CAN-5985): remote tools for agents and a
 * configured relay. Entitlement is checked on every pairing and call, not
 * here.
 */
export async function externalAgentComputersEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  const [{ isMcpRemoteControlEnabledForBrowserUser }, relay] =
    await Promise.all([
      import('@/lib/feature-flags/mcp-server'),
      import('@/lib/device-relay/config'),
    ]);
  return (
    (await isMcpRemoteControlEnabledForBrowserUser(user)) &&
    relay.readDeviceRelayConfig() !== null
  );
}
