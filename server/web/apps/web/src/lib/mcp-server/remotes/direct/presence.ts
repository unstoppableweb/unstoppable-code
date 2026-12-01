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
    // Presence that cannot be read is no evidence a computer is online.
    return NO_PEERS;
  }
}

/**
 * The account's controllable computers from relay presence, for every list
 * that shows whether a computer is online (CAN-7214). `observeComputers`
 * stays the single source: its per-user cache shares one in-flight relay read
 * between concurrent callers, and it keeps only controllable desktops.
 *
 * Never rejects. With `timeoutMs`, it resolves to no peers when the admission
 * load and relay read together take longer; the read keeps running and still
 * fills the cache for the next reader.
 */
export async function readComputerPresence(
  userId: number,
  options: { timeoutMs?: number } = {},
): Promise<readonly DeviceRelayDeviceInfo[]> {
  if (readDeviceRelayConfig() === null) return NO_PEERS;
  // `observe` handles its own rejection, so a read that fails after the timer
  // wins never surfaces as an unhandled rejection.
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
