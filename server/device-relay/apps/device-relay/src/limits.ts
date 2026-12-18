import {
  DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES,
  DEVICE_RELAY_LIVE_SHARE_MAX_FRAME_BYTES,
  DEVICE_RELAY_MAX_FRAME_BYTES,
  DEVICE_RELAY_MIN_DATA_PAYLOAD_BYTES,
} from '@canopy/protocol/device-relay';

/**
 * Every memory limit of the relay, derived from one budget so the worst case
 * provably fits the pod (see `worstCaseMemoryBytes`).
 *
 * What one connection can make the relay hold, at most:
 * - receive side: one partial message (`maxPayload` is the frame limit) and
 *   its fragment and buffered-chunk bookkeeping, one socket read chunk, the
 *   messages `ws` has
 *   already decoded from that chunk when the connection is paused (they are
 *   held, not acted on, until it resumes), and `ws` and relay bookkeeping;
 * - send side: bytes queued for the socket but not yet flushed to the
 *   kernel, each frame counted with a fixed overhead so empty frames count.
 *   Senders are paused instead of queued for once a destination passes its
 *   high-water mark or the relay passes `maxQueuedBytes`, and a paused
 *   connection's held messages produce nothing until it resumes, so the
 *   send side never overshoots by more than one message per sender;
 * - presence: at most one pending online or offline notice per device of
 *   the account, and per live-share viewer of a host (CAN-10166), coalesced
 *   while the connection is not draining.
 */
export interface DeviceRelayLimits {
  /**
   * Largest message accepted, frame header included: a live-share host's
   * frame while live share is on, which is 36 bytes over an ordinary one.
   */
  maxFrameBytes: number;
  /** Fragments one message may arrive in. */
  maxFragments: number;
  /** Socket chunks `ws` may keep for an incomplete frame. */
  maxBufferedChunks: number;
  /** Devices one account may have connected at once. */
  maxDevicesPerAccount: number;
  /**
   * Live-share viewer sockets one host device may serve at once (CAN-10166);
   * 0 while live share is off, so it costs nothing then.
   */
  maxLiveShareViewersPerHost: number;
  /** Queued bytes at which a socket's senders are paused. */
  socketHighWaterBytes: number;
  /** Queued bytes, all sockets together, at which every sender is paused. */
  maxQueuedBytes: number;
  /** Open WebSockets; further upgrades get 503. */
  maxConnections: number;
}

/** Conservative unconfigured budget; Helm supplies its larger explicit budget. */
export const DEFAULT_DEVICE_RELAY_MEMORY_BUDGET_BYTES = 640 * 1024 * 1024;

/** The smallest budget the relay accepts. */
export const MIN_DEVICE_RELAY_MEMORY_BUDGET_BYTES = 32 * 1024 * 1024;

/** Largest chunk one socket read delivers (libuv reads 64 KiB at a time). */
export const SOCKET_READ_CHUNK_BYTES = 64 * 1024;

/** Fragments a message may arrive in; desktops send whole messages. */
export const DEFAULT_MAX_FRAGMENTS = 16;

/**
 * Socket chunks `ws` may keep while a frame is incomplete. A 64 KiB frame
 * over a slow link arrives in at most a few dozen reads.
 */
export const DEFAULT_MAX_BUFFERED_CHUNKS = 256;

export const DEFAULT_MAX_DEVICES_PER_ACCOUNT = 32;

/**
 * Live-share viewer sockets per host device while live share is on: ten
 * viewers per shared entry (CAN-10118, D13), a few entries, a desktop each.
 */
export const DEFAULT_MAX_LIVE_SHARE_VIEWERS_PER_HOST = 32;

/**
 * Viewer sockets one grant may hold on a host: a person's few desktops. A
 * viewer chooses the device id its token names, so without this one grant
 * could take every place on the host.
 */
export const MAX_LIVE_SHARE_SOCKETS_PER_GRANT = 4;

/** A presence notice (`peer.online` with full device info) and its entry. */
// JSON can escape every UTF-16 code unit as six bytes. The bounded name and
// version plus keys, kind, framing and map entry fit in two KiB.
export const PRESENCE_NOTICE_BYTES = 2048;

/**
 * Memory `ws` and the relay keep per decoded message or fragment beyond its
 * bytes (buffer objects, list entries).
 */
export const PER_MESSAGE_OVERHEAD_BYTES = 256;

/** The smallest valid client text message: `{"type":"ping","sentAt":0}`. */
export const MIN_CLIENT_TEXT_MESSAGE_BYTES = 26;

/** The smallest valid client data frame. */
export const MIN_CLIENT_DATA_FRAME_BYTES =
  DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES + DEVICE_RELAY_MIN_DATA_PAYLOAD_BYTES;

/** A masked client frame header with a short payload. */
const MASKED_FRAME_HEADER_BYTES = 6;

/** Fixed per-connection bookkeeping (socket, maps, rate limiters). */
const PER_CONNECTION_FIXED_BYTES = 32 * 1024;

/**
 * Valid messages one read chunk can hold: the most a paused connection holds.
 * A paused connection that sends anything smaller is closed instead.
 */
export const MAX_HELD_MESSAGES = Math.ceil(
  SOCKET_READ_CHUNK_BYTES /
    (MASKED_FRAME_HEADER_BYTES +
      Math.min(MIN_CLIENT_TEXT_MESSAGE_BYTES, MIN_CLIENT_DATA_FRAME_BYTES)),
);

/** Receive-side worst case of one connection (see `DeviceRelayLimits`). */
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
    // Coalesced presence: one notice per device and live-share viewer,
    // online and offline.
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

/** What one sender can queue past the limits: the message that crossed them. */
function overshootBytesPerConnection(
  limits: Pick<DeviceRelayLimits, 'maxFrameBytes'>,
): number {
  return limits.maxFrameBytes + PER_MESSAGE_OVERHEAD_BYTES;
}

/**
 * The most memory the relay's buffers can hold under these limits, plus
 * `reservedBytes` held beside them (the revoked-token list).
 */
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

/**
 * The limits for `memoryBudgetBytes` with `overrides` applied. Throws when
 * the overrides no longer fit the budget, so no configuration can promise
 * more memory than the relay has.
 */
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
