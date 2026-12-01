import { createHash } from 'node:crypto';
import type { MemorySyncDeviceSession } from './device-store';

const WEB_MEMORY_DEVICE_LABEL = 'Web';

/**
 * The account's web device: a stable UUID derived from the account, so every
 * note the web saves carries the same device. It never registers a session.
 */
export function webMemoryDevice(
  accountExternalId: string,
): MemorySyncDeviceSession {
  const hex = createHash('sha256')
    .update(`memory-sync/web-device/${accountExternalId}`, 'utf8')
    .digest('hex');
  const variant = (
    (Number.parseInt(hex.slice(16, 17), 16) & 0x3) |
    0x8
  ).toString(16);
  const deviceId = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
  return { deviceId, label: WEB_MEMORY_DEVICE_LABEL, sessionId: deviceId };
}
