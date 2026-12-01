import { z } from 'zod';

const MAX_ERROR_BYTES = 32 * 1024;
const ERROR_READ_TIMEOUT_MS = 1_000;

// Reject extra fields at both levels: generation IDs, usage, provider metadata,
// content-filter details, and unknown response extensions are not proof of zero
// usage. Vercel's Messages API documents these pre-generation error families:
// https://vercel.com/docs/ai-gateway/sdks-and-apis/anthropic-messages-api#error-handling
const rejectionSchema = z
  .object({
    type: z.literal('error').optional(),
    error: z
      .object({
        type: z.string(),
        message: z.string(),
        code: z.string().nullable().optional(),
        param: z.string().nullable().optional(),
      })
      .strict(),
    request_id: z.string().optional(),
  })
  .strict();

export function isDefinitiveGatewayRejection(
  status: number,
  payload: unknown,
): boolean {
  const parsed = rejectionSchema.safeParse(payload);
  if (!parsed.success) return false;
  const { type, code, message } = parsed.data.error;
  // Providers may report filtering after processing input. Unknown codes or
  // moderation errors remain receivables even under a generic invalid-request type.
  if (
    /content.?filter|moderation|safety|gen_[0-9A-HJKMNP-TV-Z]{26}/i.test(
      message,
    )
  )
    return false;
  switch (status) {
    case 400:
    case 422:
      return (
        type === 'invalid_request_error' &&
        (code == null || code === 'invalid_request_error')
      );
    // A budget is checked before each request and rejects it before any
    // generation starts. Both documented bodies carry only `type` and `message`:
    // https://vercel.com/docs/ai-gateway/observability-and-spend/budgets#when-a-budget-is-exceeded
    case 402:
      return type === 'quota_for_entity_exceeded' && code == null;
    case 401:
      return (
        (type === 'authentication_error' || type === 'invalid_request_error') &&
        (code == null || code === 'invalid_api_key')
      );
    case 403:
      return (
        (type === 'permission_error' || type === 'access_denied') &&
        (code == null || code === 'access_denied')
      );
    case 404:
      return (
        (type === 'not_found_error' || type === 'invalid_request_error') &&
        (code == null || code === 'model_not_found')
      );
    case 413:
      return type === 'request_too_large' && code == null;
    case 429:
      return (
        type === 'rate_limit_error' &&
        (code == null || code === 'rate_limit_exceeded')
      );
    default:
      return false;
  }
}

const MAX_ERROR_IDENTITY_LENGTH = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The loggable identity of a gateway error envelope: its type and code only,
 * bounded in length. Message text can quote request content and is never read.
 */
export function readGatewayErrorIdentity(payload: unknown): {
  errorType?: string;
  errorCode?: string;
} {
  const error = isRecord(payload) ? payload['error'] : undefined;
  if (!isRecord(error)) return {};
  const type = error['type'];
  const code = error['code'];
  return {
    ...(typeof type === 'string'
      ? { errorType: type.slice(0, MAX_ERROR_IDENTITY_LENGTH) }
      : {}),
    ...(typeof code === 'string'
      ? { errorCode: code.slice(0, MAX_ERROR_IDENTITY_LENGTH) }
      : {}),
  };
}

const MAX_REFUSAL_MESSAGE_LENGTH = 300;
const MARKDOWN_CONTROL = /[\\[\]()!*_`<>#]/;

/**
 * A gateway refusal's own explanation, safe to show its user and log: one
 * line of at most 300 characters with markdown escaped, without the key or a
 * `[canopy:` token Core would match. `undefined` when the envelope has no text.
 */
export function readGatewayRefusalMessage(
  payload: unknown,
  apiKey: string,
): string | undefined {
  const error = isRecord(payload) ? payload['error'] : undefined;
  if (!isRecord(error)) return undefined;
  const param = error['param'];
  const raw =
    typeof error['message'] === 'string'
      ? error['message']
      : isRecord(param) && typeof param['message'] === 'string'
        ? param['message']
        : undefined;
  if (raw === undefined) return undefined;
  const text = (apiKey ? raw.replaceAll(apiKey, '[redacted]') : raw)
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    // Swap the bracket rather than drop the word: a single pass can't then
    // rebuild a token from nested input like `[canopy:canopy:…]`.
    .replace(/\[(?=\s*canopy:)/gi, '(')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  // The chat renders replies as markdown: keep the gateway's text inert, so it
  // can't render an image, link or HTML. A bare URL stays visible as text.
  const pieces = Array.from(text, (char) =>
    MARKDOWN_CONTROL.test(char) ? `\\${char}` : char,
  );
  const escaped = pieces.join('');
  if (escaped.length <= MAX_REFUSAL_MESSAGE_LENGTH) return escaped;
  let kept = '';
  for (const piece of pieces) {
    if (kept.length + piece.length > MAX_REFUSAL_MESSAGE_LENGTH - 1) break;
    kept += piece;
  }
  return `${kept}…`;
}

/** Inspect a teed copy only. Limits apply to bytes and elapsed time; incomplete
 * JSON is ambiguous. Cancellation must not await the still-active client branch.
 */
export async function readGatewayErrorPayload(
  response: Response,
): Promise<unknown> {
  if (
    !response.body ||
    !response.headers.get('content-type')?.includes('application/json')
  )
    return undefined;
  const reader = response.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ERROR_READ_TIMEOUT_MS);
  });
  let bytes = 0;
  let text = '';
  let completed = false;
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), expired]);
      if (!next) return undefined;
      if (next.done) {
        completed = true;
        text += decoder.decode();
        return JSON.parse(text);
      }
      bytes += next.value.byteLength;
      if (bytes > MAX_ERROR_BYTES) return undefined;
      text += decoder.decode(next.value, { stream: true });
    }
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    if (!completed) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
