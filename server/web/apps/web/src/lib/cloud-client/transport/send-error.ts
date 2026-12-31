export type CloudSendErrorKind =
  | 'definitive'
  | 'retryable'
  | 'terminal-session';

export interface CloudSendError {
  kind: CloudSendErrorKind;
  status: number;
  code?: string;
  message: string;
  retryAfterMs?: number;
}

class ClassifiedCloudSendError extends Error implements CloudSendError {
  readonly kind: CloudSendErrorKind;
  readonly status: number;
  readonly code?: string;
  readonly retryAfterMs?: number;

  constructor(
    kind: CloudSendErrorKind,
    status: number,
    details: ErrorBody,
    retryAfter?: number,
  ) {
    super(details.message);
    this.name = 'CloudSendError';
    this.kind = kind;
    this.status = status;
    if (details.code !== undefined) this.code = details.code;
    if (retryAfter !== undefined) this.retryAfterMs = retryAfter;
  }
}

interface ErrorBody {
  readonly code?: string;
  readonly message: string;
}

export function clientCloudErrorCode(code: string): string {
  return code === 'OWN_KEY_COMPUTE_LIMIT' ? 'INSUFFICIENT_CREDITS' : code;
}

const MIN_RETRY_AFTER_MS = 250;
const MAX_RETRY_AFTER_MS = 30_000;

function errorBody(body: unknown, status: number): ErrorBody {
  if (body === null || typeof body !== 'object' || !('error' in body)) {
    return { message: `Cloud send failed with status ${status}` };
  }
  const error = body.error;
  if (typeof error === 'string') return { message: error };
  if (error === null || typeof error !== 'object') {
    return { message: `Cloud send failed with status ${status}` };
  }
  const code =
    'code' in error && typeof error.code === 'string'
      ? clientCloudErrorCode(error.code)
      : undefined;
  const message =
    'message' in error && typeof error.message === 'string'
      ? error.message
      : `Cloud send failed with status ${status}`;
  return { ...(code === undefined ? {} : { code }), message };
}

function retryAfterMs(status: number, headers: Headers | undefined): number {
  const retryAfter = headers?.get('Retry-After');
  if (retryAfter !== undefined && retryAfter !== null) {
    const parsed = Number(retryAfter) * 1000;
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, parsed));
    }
  }
  return status === 409 || status === 503 ? 2000 : 5000;
}

export function classifyCloudSendError(
  status: number,
  body: unknown,
  headers?: Headers,
): CloudSendError {
  const details = errorBody(body, status);
  if (status === 409 && details.code === 'terminal_chat_state_changed') {
    return new ClassifiedCloudSendError('terminal-session', status, details);
  }
  if (
    status === 0 ||
    status === 429 ||
    status >= 500 ||
    (status === 409 &&
      (details.code === 'CLOUD_CAPABILITY_DELIVERY_BUSY' ||
        details.code === 'model_routing_in_progress'))
  ) {
    return new ClassifiedCloudSendError(
      'retryable',
      status,
      details,
      retryAfterMs(status, headers),
    );
  }
  return new ClassifiedCloudSendError('definitive', status, details);
}

export function isDefinitiveCloudSendRefusal(
  status: number,
  code: string | undefined,
): boolean {
  return (
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    (code === undefined ||
      clientCloudErrorCode(code) !== 'INSUFFICIENT_CREDITS') &&
    classifyCloudSendError(status, {
      error: { ...(code === undefined ? {} : { code }), message: '' },
    }).kind === 'definitive'
  );
}
