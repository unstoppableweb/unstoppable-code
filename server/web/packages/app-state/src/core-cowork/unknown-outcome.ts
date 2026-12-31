import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import { CoreCoworkRequestError } from './invoker';
import { isUnknownKeyedWriteOutcome } from './keyed-write-outcome';

export function isUnknownWriteError(error: unknown): boolean {
  return (
    error instanceof CoreCoworkRequestError &&
    isUnknownKeyedWriteOutcome(error.payload)
  );
}

export class CoreCoworkOutcomeUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CoreCoworkOutcomeUnknownError';
  }
}

export function isQueueRetryExpired(payload: CanopyErrorPayload): boolean {
  const details: unknown = payload.details;
  return (
    payload.code === 'core.chat.revisionConflict' &&
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === 'retry_expired'
  );
}
