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

/** Code-free control-plane refusal, shared by the daemon and lease-aware clients. */
export const DAEMON_LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';

/**
 * Code-free answers to an admitted call whose lease ended or moved while it
 * ran: the handler may already have committed (CAN-9911, CAN-10242).
 */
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

/**
 * The refusal of a call the runtime never admitted, carrying
 * `core.runtime.notAdmitted` when the operation's error schema declares it.
 */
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

/** The value-free facts of a failed process spawn: no path, argument or message. */
export interface SpawnFailureDetails {
  readonly errno: string;
  readonly stage: 'spawn';
}

// The errnos a caller can act on; any other reads as `other` (CAN-7113).
const ERRNOS: ReadonlySet<string> = new Set(['ENOENT', 'EACCES', 'ENOTDIR']);

export function isAllowlistedErrno(value: unknown): value is string {
  return typeof value === 'string' && ERRNOS.has(value);
}

/** An error's own `code` when it is an allowlisted errno, else `other`. */
export function allowlistedErrnoOrOther(error: unknown): string {
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return isAllowlistedErrno(code) ? code : 'other';
}

/** A spawn error's own `code` when it is an allowlisted errno, else `other`. */
export function spawnFailureDetails(error: unknown): SpawnFailureDetails {
  return { errno: allowlistedErrnoOrOther(error), stage: 'spawn' };
}

/**
 * Error `details` keys that carry ephemeral diagnostics for the immediate
 * caller only (for example local `commit-message` pre-commit hook output that
 * may echo secret-scanner matches, CAN-4731 / CAN-7113) and must be stripped
 * before persisting an error payload to a ledger or retaining it in a receipt.
 */
export const EPHEMERAL_ERROR_DETAIL_KEYS: ReadonlySet<string> = new Set([
  'commitOutput',
]);

/**
 * Returns `payload` with every key in {@link EPHEMERAL_ERROR_DETAIL_KEYS}
 * removed from `payload.details`, dropping `details` altogether if empty.
 */
export function stripEphemeralErrorDetails(
  payload: CanopyErrorPayload,
): CanopyErrorPayload {
  const details = payload.details;
  if (
    details === null ||
    details === undefined ||
    typeof details !== 'object' ||
    Array.isArray(details)
  )
    return payload;
  let hasEphemeral = false;
  for (const key of EPHEMERAL_ERROR_DETAIL_KEYS) {
    if (key in details) {
      hasEphemeral = true;
      break;
    }
  }
  if (!hasEphemeral) return payload;
  const sanitized: Record<string, (typeof details)[string]> = {};
  for (const [key, value] of Object.entries(details)) {
    if (!EPHEMERAL_ERROR_DETAIL_KEYS.has(key)) sanitized[key] = value;
  }
  const next: CanopyErrorPayload = { ...payload };
  if (Object.keys(sanitized).length === 0) delete next.details;
  else next.details = sanitized;
  return next;
}

/**
 * The fixed-message `internal` error for a failure nobody typed. Its
 * `details.diagnostic` keeps the original's class and frames over the wire,
 * but only where the operation's error schema admits it: a client fails any
 * other error closed as undeclared. The original stays the `runtimeCause`.
 */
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
