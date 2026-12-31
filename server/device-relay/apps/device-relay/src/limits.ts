import {
  DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES,
  DEVICE_RELAY_LIVE_SHARE_MAX_FRAME_BYTES,
  DEVICE_RELAY_MAX_FRAME_BYTES,
  DEVICE_RELAY_MIN_DATA_PAYLOAD_BYTES,
} from '@canopy/protocol/device-relay';

export interface DeviceRelayLimits {
  maxFrameBytes: number;
  maxFragments: number;
  maxBufferedChunks: number;
  maxDevicesPerAccount: number;
  maxLiveShareViewersPerHost: number;
  socketHighWaterBytes: number;
  maxQueuedBytes: number;
  maxConnections: number;
}

export const DEFAULT_DEVICE_RELAY_MEMORY_BUDGET_BYTES = 640 * 1024 * 1024;

export const MIN_DEVICE_RELAY_MEMORY_BUDGET_BYTES = 32 * 1024 * 1024;

export const SOCKET_READ_CHUNK_BYTES = 64 * 1024;

export const DEFAULT_MAX_FRAGMENTS = 16;

export const DEFAULT_MAX_BUFFERED_CHUNKS = 256;

export const DEFAULT_MAX_DEVICES_PER_ACCOUNT = 32;

export const DEFAULT_MAX_LIVE_SHARE_VIEWERS_PER_HOST = 32;

export const MAX_LIVE_SHARE_SOCKETS_PER_GRANT = 4;

export const PRESENCE_NOTICE_BYTES = 2048;

export const PER_MESSAGE_OVERHEAD_BYTES = 256;

export const MIN_CLIENT_TEXT_MESSAGE_BYTES = 26;

export const MIN_CLIENT_DATA_FRAME_BYTES =
  DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES + DEVICE_RELAY_MIN_DATA_PAYLOAD_BYTES;

const MASKED_FRAME_HEADER_BYTES = 6;

const PER_CONNECTION_FIXED_BYTES = 32 * 1024;

export const MAX_HELD_MESSAGES = Math.ceil(
  SOCKET_READ_CHUNK_BYTES /
    (MASKED_FRAME_HEADER_BYTES +
      Math.min(MIN_CLIENT_TEXT_MESSAGE_BYTES, MIN_CLIENT_DATA_FRAME_BYTES)),
);

export function receiveBytesPerConnection(
  limits: Pick<
    DeviceRelayLimits,
    | 'maxFrameBytes'
    | 'maxFragments'
    | 'maxBufferedChunks'
    | 'maxDevicesPerAccount'
    | 'maxLiveShareViewersPerHost'
  >,
): number {
  return (
    limits.maxFrameBytes +
    limits.maxFragments * PER_MESSAGE_OVERHEAD_BYTES +
    limits.maxBufferedChunks * PER_MESSAGE_OVERHEAD_BYTES +
    2 *
      (limits.maxDevicesPerAccount + limits.maxLiveShareViewersPerHost) *
      PRESENCE_NOTICE_BYTES +
    SOCKET_READ_CHUNK_BYTES +
    MAX_HELD_MESSAGES * PER_MESSAGE_OVERHEAD_BYTES +
    PER_CONNECTION_FIXED_BYTES
  );
}

export function deriveDeviceRelayLimits(
  memoryBudgetBytes: number,
  maxLiveShareViewersPerHost = 0,
): DeviceRelayLimits {
  const maxQueuedBytes = Math.floor(memoryBudgetBytes / 4);
  const shape = {
    maxFrameBytes:
      maxLiveShareViewersPerHost > 0
        ? DEVICE_RELAY_LIVE_SHARE_MAX_FRAME_BYTES
        : DEVICE_RELAY_MAX_FRAME_BYTES,
    maxFragments: DEFAULT_MAX_FRAGMENTS,
    maxBufferedChunks: DEFAULT_MAX_BUFFERED_CHUNKS,
    maxDevicesPerAccount: DEFAULT_MAX_DEVICES_PER_ACCOUNT,
    maxLiveShareViewersPerHost,
  };
  return {
    ...shape,
    socketHighWaterBytes: 4 * DEVICE_RELAY_MAX_FRAME_BYTES,
    maxQueuedBytes,
    maxConnections: Math.max(
      1,
      Math.floor(
        (memoryBudgetBytes - maxQueuedBytes) /
          (receiveBytesPerConnection(shape) +
            overshootBytesPerConnection(shape)),
      ),
    ),
  };
}

function overshootBytesPerConnection(
  limits: Pick<DeviceRelayLimits, 'maxFrameBytes'>,
): number {
  return limits.maxFrameBytes + PER_MESSAGE_OVERHEAD_BYTES;
}

export function worstCaseMemoryBytes(
  limits: DeviceRelayLimits,
  reservedBytes = 0,
): number {
  return (
    reservedBytes +
    limits.maxQueuedBytes +
    limits.maxConnections *
      (receiveBytesPerConnection(limits) + overshootBytesPerConnection(limits))
  );
}

export function resolveDeviceRelayLimits(
  memoryBudgetBytes: number,
  overrides: Partial<DeviceRelayLimits> = {},
  reservedBytes = 0,
): DeviceRelayLimits {
  const limits = {
    ...deriveDeviceRelayLimits(
      memoryBudgetBytes - reservedBytes,
      overrides.maxLiveShareViewersPerHost,
    ),
    ...overrides,
  };
  const worstCase = worstCaseMemoryBytes(limits, reservedBytes);
  if (worstCase > memoryBudgetBytes) {
    throw new RangeError(
      `Device relay limits need up to ${worstCase} bytes, more than the ${memoryBudgetBytes}-byte budget.`,
    );
  }
  return limits;
}
