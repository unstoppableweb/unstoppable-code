/**
 * Codes a desktop sends, in a failed `portal.chat.send` or
 * `portal.standalone_chat.send` payload's `response`, for a send it refused
 * before anything was saved (CAN-6701).
 */
const CHAT_SEND_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'model_gateway_refused',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The stable refusal a failed chat send carries, or null. Only known codes
 * with a non-empty sentence are accepted; anything else keeps the ordinary
 * failure text.
 */
export function readChatSendRefusal(
  response: unknown,
): { code: string; message: string } | null {
  return isRecord(response) &&
    typeof response.code === 'string' &&
    CHAT_SEND_REFUSAL_CODES.has(response.code) &&
    typeof response.message === 'string' &&
    response.message.trim().length > 0
    ? { code: response.code, message: response.message }
    : null;
}

/** A send the desktop refused before saving it, for a stable reason. */
export class RemoteControlSendRefusedError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = 'RemoteControlSendRefusedError';
    this.code = code;
  }
}

/**
 * The error for a failed send result: a {@link RemoteControlSendRefusedError} when
 * the desktop gave a stable refusal code, else a plain error with `fallback`.
 */
export function sendResultError(
  result: { error?: string; errorCode?: string },
  fallback: string,
): Error {
  return result.errorCode !== undefined &&
    CHAT_SEND_REFUSAL_CODES.has(result.errorCode) &&
    result.error !== undefined &&
    result.error.trim().length > 0
    ? new RemoteControlSendRefusedError(result.errorCode, result.error)
    : new Error(result.error ?? fallback);
}

/** Whether a failed send's sentence is the desktop's own, shown as is. */
export function isAuthoredSendFailure(error: unknown): boolean {
  return error instanceof RemoteControlSendRefusedError;
}
