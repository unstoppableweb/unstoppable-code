import {
  CANOPY_NOT_ADMITTED_CODE,
  canopyErrorDiagnostic,
  CanopyErrorPayloadSchema,
  type CanopyErrorKind,
  type CanopyErrorPayload,
  type CanopyRetryDirective,
} from '@canopy/protocol/canopy-core';

const NEVER_RETRY = { kind: 'never' } as const;
const SAME_REQUEST_RETRY = { kind: 'same_request' } as const;

export const DAEMON_LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';

export const DAEMON_LEASE_FENCED_MESSAGES = {
  released: 'The client lease was released.',
  evicted: 'The client lease expired.',
  moved: 'The client lease moved to another connection.',
} as const;

export class CanopyOperationError extends Error {
  public readonly payload: CanopyErrorPayload;
  public readonly runtimeCause: unknown;

  public constructor(payload: CanopyErrorPayload, runtimeCause?: unknown) {
    const validatedPayload = CanopyErrorPayloadSchema.parse(payload);
    super(validatedPayload.message);
    this.name = 'CanopyOperationError';
    this.payload = validatedPayload;
    Object.defineProperty(this, 'runtimeCause', {
      configurable: false,
      enumerable: false,
      writable: false,
      value: runtimeCause,
    });
  }

  public toJSON(): CanopyErrorPayload {
    return this.payload;
  }
}

function operationError(
  kind: CanopyErrorKind,
  message: string,
  retry: CanopyRetryDirective,
  runtimeCause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    { kind, message: message.slice(0, 4_096), retry },
    runtimeCause,
  );
}

export function canopyInvalidArgumentError(
  message: string,
  runtimeCause?: unknown,
): CanopyOperationError {
  return operationError('invalid_argument', message, NEVER_RETRY, runtimeCause);
}

export function canopyUnauthenticatedError(
  message = 'Caller authentication is invalid.',
  runtimeCause?: unknown,
): CanopyOperationError {
  return operationError('unauthenticated', message, NEVER_RETRY, runtimeCause);
}

export function canopyPermissionDeniedError(
  message = 'The caller is not permitted to perform this operation.',
  runtimeCause?: unknown,
): CanopyOperationError {
  return operationError(
    'permission_denied',
    message,
    NEVER_RETRY,
    runtimeCause,
  );
}

export function canopyDeadlineExceededError(
  message = 'The operation deadline was exceeded.',
  retry: CanopyRetryDirective = SAME_REQUEST_RETRY,
): CanopyOperationError {
  return operationError('deadline_exceeded', message, retry);
}

export function canopyCancelledError(
  message = 'The operation was cancelled.',
): CanopyOperationError {
  return operationError('cancelled', message, NEVER_RETRY);
}

export function canopyUnavailableError(
  message = 'The runtime is unavailable.',
  retry: CanopyRetryDirective = SAME_REQUEST_RETRY,
): CanopyOperationError {
  return operationError('unavailable', message, retry);
}

export function canopyNotAdmittedError(
  payload: CanopyErrorPayload,
  declared: boolean,
): CanopyOperationError {
  return new CanopyOperationError(
    declared ? { ...payload, code: CANOPY_NOT_ADMITTED_CODE } : payload,
  );
}

export function canopyStreamBufferExhaustedError(): CanopyOperationError {
  return operationError(
    'resource_exhausted',
    'Stream buffer capacity exceeded.',
    { kind: 'after_refresh', resource: 'stream' },
  );
}

export function canopyCapabilityUnavailableError(
  message = 'The requested operation is unavailable.',
): CanopyOperationError {
  return operationError('capability_unavailable', message, NEVER_RETRY);
}

export function canopyInvalidHandlerResultError(): CanopyOperationError {
  return operationError(
    'internal',
    'The operation returned an invalid result.',
    NEVER_RETRY,
  );
}

export function canopyInternalError(
  message = 'The operation failed.',
  runtimeCause?: unknown,
): CanopyOperationError {
  return operationError('internal', message, NEVER_RETRY, runtimeCause);
}

export interface SpawnFailureDetails {
  readonly errno: string;
  readonly stage: 'spawn';
}

const ERRNOS: ReadonlySet<string> = new Set(['ENOENT', 'EACCES', 'ENOTDIR']);

export function isAllowlistedErrno(value: unknown): value is string {
  return typeof value === 'string' && ERRNOS.has(value);
}

export function allowlistedErrnoOrOther(error: unknown): string {
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return isAllowlistedErrno(code) ? code : 'other';
}

export function spawnFailureDetails(error: unknown): SpawnFailureDetails {
  return { errno: allowlistedErrnoOrOther(error), stage: 'spawn' };
}

export const EPHEMERAL_ERROR_DETAIL_KEYS: ReadonlySet<string> = new Set([
  'commitOutput',
]);

export const REMOTE_HIDDEN_ERROR_DETAIL_KEYS: ReadonlySet<string> = new Set([
  'diagnostic',
]);

export function stripEphemeralErrorDetails(
  payload: CanopyErrorPayload,
): CanopyErrorPayload {
  return withoutErrorDetails(payload, EPHEMERAL_ERROR_DETAIL_KEYS);
}

export function withoutErrorDetails(
  payload: CanopyErrorPayload,
  hidden: ReadonlySet<string>,
): CanopyErrorPayload {
  const details = payload.details;
  if (
    details === null ||
    details === undefined ||
    typeof details !== 'object' ||
    Array.isArray(details)
  )
    return payload;
  if (!Array.from(hidden).some((key) => key in details)) return payload;
  const sanitized: Record<string, (typeof details)[string]> = {};
  for (const [key, value] of Object.entries(details)) {
    if (!hidden.has(key)) sanitized[key] = value;
  }
  const next: CanopyErrorPayload = { ...payload };
  if (Object.keys(sanitized).length === 0) delete next.details;
  else next.details = sanitized;
  return next;
}

export function canopyUnexpectedError(
  error: unknown,
  errorSchema: { safeParse(value: unknown): { success: boolean } },
  message = 'The operation failed.',
): CanopyOperationError {
  const payload: CanopyErrorPayload = {
    kind: 'internal',
    message,
    details: { diagnostic: canopyErrorDiagnostic(error) },
    retry: NEVER_RETRY,
  };
  return errorSchema.safeParse(payload).success
    ? new CanopyOperationError(payload, error)
    : operationError('internal', message, NEVER_RETRY, error);
}
