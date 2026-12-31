// Browser-safe: no Node imports, so the HTTP binding can throw it too.
import type {
  CanopyErrorPayload,
  CanopyJsonRpcMessage,
} from '@canopy/protocol/canopy-core';

export class CanopyTransportError extends Error {
  constructor(readonly payload: CanopyErrorPayload) {
    super(payload.message);
    this.name = 'CanopyTransportError';
  }
}

/**
 * Match core-client's local error for a request at or past its deadline.
 * Responses, notifications and requests without a deadline return `null`.
 */
export function expiredRequestDeadline(
  message: CanopyJsonRpcMessage,
): CanopyTransportError | null {
  if (!('method' in message) || !('id' in message)) return null;
  const deadlineAt = message.params._meta?.deadlineAt;
  if (deadlineAt === undefined) return null;
  // Parse even long fractional seconds before sampling the write-time clock.
  const deadlineMs = Date.parse(deadlineAt);
  if (deadlineMs <= Date.now()) {
    return new CanopyTransportError({
      kind: 'deadline_exceeded',
      message: 'The request deadline passed.',
      retry: { kind: 'same_request' },
    });
  }
  return null;
}
