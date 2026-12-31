export async function externalAgentComputersEnabled(): Promise<boolean> {
  const relay = await import('@/lib/device-relay/config');
  return relay.readDeviceRelayConfig() !== null;
}
