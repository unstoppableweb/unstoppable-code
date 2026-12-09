/**
 * Whether hosted agents can pair computers over the direct Remote Control
 * protocol (CAN-5985): it needs a configured relay. Entitlement is checked on
 * every pairing and call, not here.
 */
export async function externalAgentComputersEnabled(): Promise<boolean> {
  const relay = await import('@/lib/device-relay/config');
  return relay.readDeviceRelayConfig() !== null;
}
