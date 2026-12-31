import 'server-only';
import type { DeviceRelayDeviceInfo } from '@canopy/protocol/device-relay';
import { readDeviceRelayConfig } from '@/lib/device-relay/config';
import { loadHostedAdmissionUser } from './admission-user';
import { getHostedRemoteRuntime } from './runtime';

const NO_PEERS: readonly DeviceRelayDeviceInfo[] = [];

async function observe(
  userId: number,
): Promise<readonly DeviceRelayDeviceInfo[]> {
  try {
    const user = await loadHostedAdmissionUser(userId);
    if (user === null) return NO_PEERS;
    return await getHostedRemoteRuntime().observeComputers(user);
  } catch {
    return NO_PEERS;
  }
}

export async function readComputerPresence(
  userId: number,
  options: { timeoutMs?: number } = {},
): Promise<readonly DeviceRelayDeviceInfo[]> {
  if (readDeviceRelayConfig() === null) return NO_PEERS;
  const read = observe(userId);
  const { timeoutMs } = options;
  if (timeoutMs === undefined) return read;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<readonly DeviceRelayDeviceInfo[]>((resolve) => {
    timer = setTimeout(() => resolve(NO_PEERS), timeoutMs);
  });
  try {
    return await Promise.race([read, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
