// Object storage errors (CAN-7960). The predicates check the numeric `code`
// (or `statusCode`) by shape, so they accept native GCS errors, which the GCS
// backend passes through unwrapped, and `ObjectStoreError` alike.

export type ObjectStoreErrorStatus = 400 | 404 | 412;

export class ObjectStoreError extends Error {
  override readonly name = 'ObjectStoreError';
  /** The HTTP-like status; absent for I/O and configuration failures. */
  readonly code: ObjectStoreErrorStatus | undefined;
  readonly statusCode: ObjectStoreErrorStatus | undefined;

  constructor(
    message: string,
    options: { status?: ObjectStoreErrorStatus; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.code = options.status;
    this.statusCode = options.status;
  }
}

export function objectNotFound(cause?: unknown): ObjectStoreError {
  return new ObjectStoreError('No such object.', { status: 404, cause });
}

export function preconditionFailed(cause?: unknown): ObjectStoreError {
  return new ObjectStoreError('Object precondition failed.', {
    status: 412,
    cause,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasStatus(error: unknown, status: number): boolean {
  if (!isRecord(error)) return false;
  const text = String(status);
  return (
    error.code === status ||
    error.code === text ||
    error.statusCode === status ||
    error.statusCode === text
  );
}

export function isNotFound(error: unknown): boolean {
  return hasStatus(error, 404);
}

export function isPreconditionFailure(error: unknown): boolean {
  return hasStatus(error, 412);
}
