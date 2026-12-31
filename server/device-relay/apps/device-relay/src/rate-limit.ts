export interface ConnectionRateLimits {
  burstBytes: number;
  bytesPerSecond: number;
  burstMessages: number;
  messagesPerSecond: number;
}

export interface DeviceRelayRateLimits extends ConnectionRateLimits {
  burstDeviceUpdates: number;
  deviceUpdatesPerSecond: number;
}

export const DEFAULT_DEVICE_RELAY_RATE_LIMITS: DeviceRelayRateLimits = {
  burstBytes: 16 * 1024 * 1024,
  bytesPerSecond: 8 * 1024 * 1024,
  burstMessages: 4000,
  messagesPerSecond: 2000,
  burstDeviceUpdates: 10,
  deviceUpdatesPerSecond: 1,
};

export interface ConnectionRateLimiter {
  charge(bytes: number): number;
  tryConsume(bytes: number): boolean;
}

export function createConnectionRateLimiter(
  limits: ConnectionRateLimits,
  now: () => number,
): ConnectionRateLimiter {
  let bytes = limits.burstBytes;
  let messages = limits.burstMessages;
  let refilledAt = now();

  const refill = (): void => {
    const current = now();
    const elapsedSeconds = Math.max(0, current - refilledAt) / 1000;
    refilledAt = current;
    bytes = Math.min(
      limits.burstBytes,
      bytes + elapsedSeconds * limits.bytesPerSecond,
    );
    messages = Math.min(
      limits.burstMessages,
      messages + elapsedSeconds * limits.messagesPerSecond,
    );
  };

  const deficitMs = (balance: number, perSecond: number): number =>
    balance >= 0 || perSecond <= 0 ? 0 : (-balance / perSecond) * 1000;

  return {
    charge(size: number): number {
      refill();
      bytes -= size;
      messages -= 1;
      return Math.ceil(
        Math.max(
          deficitMs(bytes, limits.bytesPerSecond),
          deficitMs(messages, limits.messagesPerSecond),
        ),
      );
    },
    tryConsume(size: number): boolean {
      refill();
      if (bytes < size || messages < 1) return false;
      bytes -= size;
      messages -= 1;
      return true;
    },
  };
}
