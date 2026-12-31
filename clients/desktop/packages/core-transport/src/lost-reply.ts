import {
  encodeCanopyError,
  type CanopyErrorPayload,
  type CanopyJsonRpcId,
  type CanopyJsonRpcMessage,
} from '@canopy/protocol/canopy-core';

const lostReplies = new WeakSet<object>();

export function canopyLostReply(
  id: CanopyJsonRpcId,
  error: CanopyErrorPayload,
): CanopyJsonRpcMessage {
  const message: CanopyJsonRpcMessage = {
    jsonrpc: '2.0',
    id,
    error: encodeCanopyError(error),
  };
  lostReplies.add(message);
  return message;
}

export function isCanopyLostReply(message: object): boolean {
  return lostReplies.has(message);
}

const preWriteRefusals = new WeakSet<object>();

export function markCanopyPreWriteRefusal<T extends object>(error: T): T {
  preWriteRefusals.add(error);
  return error;
}

export function isCanopyPreWriteRefusal(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && preWriteRefusals.has(error)
  );
}
