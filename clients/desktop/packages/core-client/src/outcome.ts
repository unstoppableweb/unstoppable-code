import {
  CanopyErrorPayloadSchema,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';

import { CanopyClientError } from './errors';

const answers = new WeakSet<object>();
export const isCanopyAnswer = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && answers.has(error);
export function markCanopyAnswer<E extends object>(error: E): E {
  answers.add(error);
  return error;
}

const invalidResults = new WeakSet<object>();
export const isCanopyInvalidResult = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && invalidResults.has(error);
export function markCanopyInvalidResult<E extends object>(error: E): E {
  invalidResults.add(error);
  return error;
}

export const CANOPY_OUTCOME_UNKNOWN_MESSAGE = 'The outcome is unknown.';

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

export function isCanopyOutcomeUnknown(value: unknown): boolean {
  if (value instanceof CanopyClientError)
    return isOutcomeUnknownPayload(value.payload);
  const parsed = CanopyErrorPayloadSchema.safeParse(value);
  return parsed.success && isOutcomeUnknownPayload(parsed.data);
}
