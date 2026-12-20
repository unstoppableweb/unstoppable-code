import {
  encodeCanopyError,
  type CanopyErrorPayload,
  type CanopyJsonRpcId,
  type CanopyJsonRpcMessage,
} from '@canopy/protocol/canopy-core';

/**
 * Error responses a binding made up for a request whose own reply it lost
 * (CAN-6940). The core never answered them, so a client reads one as a lost
 * call rather than as the operation's answer. Held by identity in this
 * process: no peer can send one.
 */
const lostReplies = new WeakSet<object>();

/** The response a binding delivers for request `id` when its reply is lost. */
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

/** Whether `message` is a binding's stand-in for a reply it lost. */
export function isCanopyLostReply(message: object): boolean {
  return lostReplies.has(message);
}

/**
 * Errors a binding raised before handing a request's bytes to its transport
 * (invalid envelope, oversized frame, expired deadline before write, or
 * already-closed connection). Held by identity in this process so a client can
 * distinguish a proven pre-write refusal from a post-write failure.
 */
const preWriteRefusals = new WeakSet<object>();

/** Marks `error` as a refusal raised before any request bytes were written. */
export function markCanopyPreWriteRefusal<T extends object>(error: T): T {
  preWriteRefusals.add(error);
  return error;
}

/** Whether `error` was marked as a proven pre-write refusal by a binding. */
export function isCanopyPreWriteRefusal(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && preWriteRefusals.has(error)
  );
}
