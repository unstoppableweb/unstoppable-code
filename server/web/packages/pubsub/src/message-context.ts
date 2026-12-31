import type { BackendLogger } from '@canopy/backend-logging';

export interface MessageContext {
  readonly messageId: string;
  readonly deliveryAttempt: number;
  readonly signal: AbortSignal;
  ack(): void;
  nack(): void;
}

export type PublishResult =
  | { status: 'disabled'; eventId: string }
  | { status: 'failed'; eventId: string }
  | { status: 'published'; eventId: string; messageId: string };

export type TransportLogger = Pick<BackendLogger, 'error' | 'info' | 'warn'>;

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
