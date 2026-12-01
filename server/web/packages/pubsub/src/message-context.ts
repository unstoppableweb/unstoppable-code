import type { BackendLogger } from '@canopy/backend-logging';

/**
 * Per-message delivery metadata handed to a business handler.
 *
 * The `ack`/`nack` handles are idempotent: the {@link AsyncSubscriber} base
 * guards them so calling either more than once (or letting the base settle the
 * message after the handler returns) is safe and never double-acks Pub/Sub.
 */
export interface MessageContext {
  /** The Pub/Sub message ID. */
  readonly messageId: string;
  /** 1-based delivery attempt (Pub/Sub `deliveryAttempt`, defaults to 1). */
  readonly deliveryAttempt: number;
  /** Subscriber lifecycle cancellation, including graceful shutdown. */
  readonly signal: AbortSignal;
  /** Acknowledge the message (success). */
  ack(): void;
  /** Negatively acknowledge the message (retry / eventually DLQ). */
  nack(): void;
}

/**
 * The outcome a publisher reports to its caller.
 *
 * A transport error is swallowed by {@link AsyncPublisher} (so it cannot break
 * the caller's transaction) and surfaces as `failed` plus a redacted error log.
 * `disabled` is reserved for the enabled gate being off, so callers and metrics
 * can tell an intentional no-op apart from a real delivery outage.
 */
export type PublishResult =
  | { status: 'disabled'; eventId: string }
  | { status: 'failed'; eventId: string }
  | { status: 'published'; eventId: string; messageId: string };

/** Minimal shared logger surface the transport bases log through (no PII). */
export type TransportLogger = Pick<BackendLogger, 'error' | 'info' | 'warn'>;

// Closed set of system errno codes worth keeping; anything else (including a
// custom `code` that could carry data) is dropped.
const ALLOWED_ERRNO_CODES: ReadonlySet<string> = new Set([
  'EACCES',
  'EADDRINUSE',
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOENT',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
]);
const MAX_GRPC_STATUS_CODE = 16;

function safeCode(error: Error): number | string | undefined {
  const code: unknown = Reflect.get(error, 'code');
  if (
    typeof code === 'number' &&
    Number.isInteger(code) &&
    code >= 0 &&
    code <= MAX_GRPC_STATUS_CODE
  ) {
    return code;
  }
  return typeof code === 'string' && ALLOWED_ERRNO_CODES.has(code)
    ? code
    : undefined;
}

/**
 * Reduce an unknown thrown value to a log-safe shape.
 *
 * Error messages are intentionally not preserved: parser and provider errors
 * can echo message bytes, including recipient data. The error class and, when
 * it is a gRPC status (0-16) or an allowlisted errno such as `EADDRINUSE`, its
 * code remain useful for operational grouping without risking payload
 * disclosure.
 */
export function redactError(error: unknown): {
  name: string;
  code?: number | string;
} {
  if (error instanceof Error) {
    const code = safeCode(error);
    return code === undefined
      ? { name: error.name }
      : { name: error.name, code };
  }
  return { name: 'UnknownError' };
}
