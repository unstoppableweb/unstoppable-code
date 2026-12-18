import {
  CanopyErrorPayloadSchema,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';

import { CanopyClientError } from './errors';

/** Error replies the core sent (CAN-9912), never ones made up for a lost call. */
const answers = new WeakSet<object>();
export const isCanopyAnswer = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && answers.has(error);
export function markCanopyAnswer<E extends object>(error: E): E {
  answers.add(error);
  return error;
}

/**
 * A reply the core did send whose result this client refused against the
 * operation's result schema (CAN-9909): a defect, never a lost call, even
 * when the connection closes before a caller looks at the error.
 */
const invalidResults = new WeakSet<object>();
export const isCanopyInvalidResult = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && invalidResults.has(error);
export function markCanopyInvalidResult<E extends object>(error: E): E {
  invalidResults.add(error);
  return error;
}

export const CANOPY_OUTCOME_UNKNOWN_MESSAGE = 'The outcome is unknown.';

/**
 * A keyed write whose reply was lost after it was sent: it may have completed.
 * Callers never show it as failed and never resend it; they show that the
 * outcome couldn't be confirmed and offer a check or refresh. On the wire it is
 * `unavailable` with retry `never`, so no protocol change carries it.
 */
export class CanopyOutcomeUnknownError extends CanopyClientError {
  public readonly outcome = 'outcome_unknown' as const;

  public constructor() {
    super({
      kind: 'unavailable',
      message: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
      retry: { kind: 'never' },
    });
    this.name = 'CanopyOutcomeUnknownError';
  }
}

function isOutcomeUnknownPayload(payload: CanopyErrorPayload): boolean {
  return payload.kind === 'unavailable' && payload.retry.kind === 'never';
}

/**
 * Whether `value` is an unknown outcome: a client error, or the wire payload a
 * relay or web invoker flattens it to, of kind `unavailable` with retry `never`.
 * Only a schema-exact payload matches. Whether the call was a keyed write is
 * the caller's check.
 */
export function isCanopyOutcomeUnknown(value: unknown): boolean {
  if (value instanceof CanopyClientError)
    return isOutcomeUnknownPayload(value.payload);
  const parsed = CanopyErrorPayloadSchema.safeParse(value);
  return parsed.success && isOutcomeUnknownPayload(parsed.data);
}
