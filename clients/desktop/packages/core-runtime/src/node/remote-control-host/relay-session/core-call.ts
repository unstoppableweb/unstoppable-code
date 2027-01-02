import {
  REMOTE_CORE_DEFAULT_DEADLINE_MS,
  REMOTE_CORE_GATE_CODES,
  REMOTE_METHODS,
  type CoreCallParams,
  type CoreCallResult,
} from '@canopy/protocol/remote-control';
import { CanopyErrorPayloadSchema } from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  REMOTE_HIDDEN_ERROR_DETAIL_KEYS,
  withoutErrorDetails,
} from '../../../runtime/errors';
import { isRecord } from '../../type-guards';
import type { SessionClock } from '../session-clock';

export type CoreCallFailure = Extract<CoreCallResult, { ok: false }>;

export function coreCallFailure(
  kind: string,
  message: string,
  code?: string,
  retry: NonNullable<CoreCallFailure['error']['retry']> = { kind: 'never' },
): CoreCallFailure {
  return {
    ok: false,
    error: { kind, message, ...(code ? { code } : {}), retry },
  };
}

export function gateRelayCoreCall(
  request: CoreCallParams,
  expiries: boolean,
  clock: SessionClock,
): CoreCallFailure | { readonly deadlineAt: string } {
  if (!expiries)
    return coreCallFailure(
      'failed_precondition',
      'Reload this page to use this.',
      REMOTE_CORE_GATE_CODES.controllerIncompatible,
    );
  const { expiry } = request;
  if (!expiry)
    return coreCallFailure(
      'invalid_argument',
      'The call carries no expiry.',
      REMOTE_CORE_GATE_CODES.expiryRequired,
    );
  const reading = clock.read();
  if (expiry.generation !== reading.generation)
    return coreCallFailure(
      'failed_precondition',
      "The call's expiry was set on an earlier session clock.",
      REMOTE_CORE_GATE_CODES.staleClock,
      { kind: 'after_refresh', resource: REMOTE_METHODS.sessionClock },
    );
  if (expiry.at <= reading.reading)
    return coreCallFailure(
      'deadline_exceeded',
      'The call expired before this computer could run it.',
      REMOTE_CORE_GATE_CODES.deliveryExpired,
    );
  const budget = Math.min(
    expiry.at - reading.reading,
    REMOTE_CORE_DEFAULT_DEADLINE_MS,
  );
  return { deadlineAt: new Date(Date.now() + budget).toISOString() };
}

export function asCoreCallFailure(error: unknown): CoreCallFailure {
  if (!(error instanceof CanopyOperationError))
    return coreCallFailure('internal', 'The request could not be completed.');
  const { kind, message, code, details, retry } = withoutErrorDetails(
    error.payload,
    REMOTE_HIDDEN_ERROR_DETAIL_KEYS,
  );
  return {
    ok: false,
    error: {
      kind,
      message,
      ...(code ? { code } : {}),
      ...(details === undefined ? {} : { details }),
      retry,
    },
  };
}

export function asRelayedEnd(frame: unknown): unknown {
  if (!isRecord(frame)) return frame;
  const error = CanopyErrorPayloadSchema.safeParse(frame.error);
  return error.success
    ? {
        ...frame,
        error: withoutErrorDetails(error.data, REMOTE_HIDDEN_ERROR_DETAIL_KEYS),
      }
    : frame;
}
