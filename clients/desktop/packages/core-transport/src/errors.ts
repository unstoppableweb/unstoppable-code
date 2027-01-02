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

export function expiredRequestDeadline(
  message: CanopyJsonRpcMessage,
): CanopyTransportError | null {
  if (!('method' in message) || !('id' in message)) return null;
  const deadlineAt = message.params._meta?.deadlineAt;
  if (deadlineAt === undefined) return null;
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
