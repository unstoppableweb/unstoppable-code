import {
  AnthropicStreamTranslator,
  anthropicMessageFromChat,
  translateAnthropicRequest,
  type TranslatedRequest,
} from './anthropic';
import {
  ResponsesStreamTranslator,
  responsesObjectFromChat,
  translateResponsesRequest,
  type TranslatedResponsesRequest,
} from './responses';
import {
  BobTranslationError,
  cleanUpstreamMessage,
  encodeJson,
  isRecord,
  parseJsonObject,
  SSE_KEEPALIVE,
  SseReader,
  type SseEvent,
  stringField,
} from './shared';

export type BobClientApi = 'anthropic-messages' | 'responses';

export const IBM_BOB_CHAT_COMPLETIONS_PATH = '/v1/chat/completions';

const MAX_BOB_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_BOB_ERROR_BYTES = 64 * 1024;
const BOB_ERROR_BODY_TIMEOUT_MS = 10_000;

export function bobClientRequestForPath(
  apiPath: string,
): { readonly api: BobClientApi; readonly countTokens: boolean } | undefined {
  if (apiPath === '/v1/messages')
    return { api: 'anthropic-messages', countTokens: false };
  if (apiPath === '/v1/messages/count_tokens')
    return { api: 'anthropic-messages', countTokens: true };
  if (apiPath === '/responses') return { api: 'responses', countTokens: false };
  return undefined;
}

export function bobUpstreamPathForClientPath(apiPath: string): string {
  return apiPath === '/responses'
    ? '/chat/completions'
    : IBM_BOB_CHAT_COMPLETIONS_PATH;
}

export type BobPreparedRequest =
  | {
      readonly kind: 'forward';
      readonly api: BobClientApi;
      readonly body: Uint8Array<ArrayBuffer>;
      readonly translation: TranslatedRequest | TranslatedResponsesRequest;
    }
  | {
      readonly kind: 'respond';
      readonly response: Response;
    };

export function bobClientError(
  api: BobClientApi,
  status: number,
  message: string,
): Response {
  if (api === 'anthropic-messages')
    return Response.json(
      { type: 'error', error: { type: anthropicErrorType(status), message } },
      { status },
    );
  return Response.json(
    {
      error: {
        message,
        type: openAiErrorType(status),
        code: null,
        param: null,
      },
    },
    { status },
  );
}

function anthropicErrorType(status: number): string {
  switch (status) {
    case 400:
      return 'invalid_request_error';
    case 401:
      return 'authentication_error';
    case 403:
      return 'permission_error';
    case 404:
      return 'not_found_error';
    case 413:
      return 'request_too_large';
    case 429:
      return 'rate_limit_error';
    case 529:
      return 'overloaded_error';
    default:
      return 'api_error';
  }
}

function openAiErrorType(status: number): string {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'server_error';
  return 'invalid_request_error';
}

export function prepareBobRequest(
  api: BobClientApi,
  body: Uint8Array,
  options: { readonly countTokens?: boolean } = {},
): BobPreparedRequest {
  if (options.countTokens)
    return {
      kind: 'respond',
      response: bobClientError(
        api,
        404,
        "IBM Bob doesn't offer token counting.",
      ),
    };
  try {
    const request = parseJsonObject(body);
    const translation =
      api === 'anthropic-messages'
        ? translateAnthropicRequest(request)
        : translateResponsesRequest(request);
    return {
      kind: 'forward',
      api,
      body: encodeJson(translation.body),
      translation,
    };
  } catch (error) {
    if (!(error instanceof BobTranslationError)) throw error;
    return {
      kind: 'respond',
      response: bobClientError(api, 400, error.message),
    };
  }
}

export function ibmBobRequestHeaders(
  apiKey: string,
  userAgent: string,
): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-api-key': apiKey,
    'user-agent': userAgent,
  };
}

export function moveBearerToApiKeyHeader(headers: Headers): void {
  const authorization = headers.get('authorization');
  headers.delete('authorization');
  if (authorization === null) return;
  const key = authorization.replace(/^Bearer\s+/i, '');
  if (key) headers.set('x-api-key', key);
}

export const IBM_BOB_CLIENT_USER_AGENT = 'bob-ide/2.0.1';

export function ibmBobUserAgent(client: string): string {
  const token = client
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return token
    ? `${IBM_BOB_CLIENT_USER_AGENT} (compatible; ${token})`
    : IBM_BOB_CLIENT_USER_AGENT;
}

async function readLimited(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  timeoutMs?: number,
): Promise<string | undefined> {
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired =
    timeoutMs === undefined
      ? undefined
      : new Promise<'expired'>((resolve) => {
          timer = setTimeout(() => resolve('expired'), timeoutMs);
        });
  try {
    for (;;) {
      const next = expired
        ? await Promise.race([reader.read(), expired])
        : await reader.read();
      if (next === 'expired') {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      const { done, value } = next;
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

export type BobFailureKind = 'perimeter' | 'credential' | 'refused' | 'other';

export function classifyBobFailure(
  status: number,
  contentType: string | null,
  bodyText: string,
): BobFailureKind {
  const html =
    contentType?.toLowerCase().includes('text/html') === true ||
    /^\s*<(!doctype|html)/i.test(bodyText);
  if (html && (status === 401 || status === 403)) return 'perimeter';
  if (status === 401) return 'credential';
  if (status === 402 || status === 403) return 'refused';
  return 'other';
}

export function bobErrorMessage(
  bodyText: string,
  redact: readonly string[] = [],
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const error = parsed.error;
  const message =
    (isRecord(error) ? stringField(error, 'message') : undefined) ??
    stringField(parsed, 'message') ??
    (typeof error === 'string' ? error : undefined);
  if (!message) return undefined;
  return cleanUpstreamMessage(message, redact) || undefined;
}

export const IBM_BOB_PERIMETER_MESSAGE =
  "IBM Bob's network refused this request before checking the API key, so the key was not rejected. IBM may have changed which clients it accepts.";

export interface BobAdaptedResponse {
  readonly response: Response;
  readonly failure?: BobFailureKind;
  readonly message?: string;
}

export async function adaptBobResponse(
  prepared: Extract<BobPreparedRequest, { kind: 'forward' }>,
  upstream: Response,
  options: { readonly redact?: readonly string[] } = {},
): Promise<BobAdaptedResponse> {
  const { api, translation } = prepared;
  const contentType = upstream.headers.get('content-type');
  if (upstream.status >= 400) {
    const text =
      (await readLimited(
        upstream.body,
        MAX_BOB_ERROR_BYTES,
        BOB_ERROR_BODY_TIMEOUT_MS,
      )) ?? '';
    const failure = classifyBobFailure(upstream.status, contentType, text);
    const message =
      failure === 'perimeter'
        ? IBM_BOB_PERIMETER_MESSAGE
        : (bobErrorMessage(text, options.redact) ??
          `IBM Bob returned HTTP ${String(upstream.status)}.`);
    const response = bobClientError(
      api,
      failure === 'perimeter' ? 403 : upstream.status,
      message,
    );
    const retryAfter = upstream.headers.get('retry-after');
    if (retryAfter !== null) response.headers.set('retry-after', retryAfter);
    return { response, failure, message };
  }
  const streamed =
    contentType?.toLowerCase().includes('text/event-stream') === true;
  if (translation.stream) {
    if (!streamed || !upstream.body) {
      await upstream.body?.cancel().catch(() => {});
      return {
        response: bobClientError(
          api,
          502,
          'IBM Bob did not stream its response.',
        ),
        failure: 'other',
      };
    }
    const translator =
      api === 'anthropic-messages'
        ? new AnthropicStreamTranslator(translation.model, options.redact)
        : new ResponsesStreamTranslator(
            responsesTranslation(translation),
            options.redact,
          );
    return {
      response: new Response(translateEventStream(upstream.body, translator), {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        },
      }),
    };
  }
  const text = await readLimited(upstream.body, MAX_BOB_RESPONSE_BYTES);
  let chat: unknown;
  try {
    chat = text === undefined ? undefined : JSON.parse(text);
  } catch {
    chat = undefined;
  }
  if (!isRecord(chat))
    return {
      response: bobClientError(
        api,
        502,
        'IBM Bob returned an unreadable response.',
      ),
      failure: 'other',
    };
  try {
    return {
      response: Response.json(
        api === 'anthropic-messages'
          ? anthropicMessageFromChat(chat, translation.model)
          : responsesObjectFromChat(chat, responsesTranslation(translation)),
      ),
    };
  } catch (error) {
    if (!(error instanceof BobTranslationError)) throw error;
    return {
      response: bobClientError(api, 502, error.message),
      failure: 'other',
    };
  }
}

function responsesTranslation(
  translation: TranslatedRequest | TranslatedResponsesRequest,
): TranslatedResponsesRequest {
  return 'customToolNames' in translation
    ? translation
    : { ...translation, customToolNames: new Set<string>() };
}

interface StreamTranslator {
  push(data: string): Uint8Array[];
  end(): Uint8Array[];
  fail(message: string): Uint8Array[];
  readonly done: boolean;
}

function translateEventStream(
  body: ReadableStream<Uint8Array>,
  translator: StreamTranslator,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const sse = new SseReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller): Promise<void> {
        for (;;) {
          let result: ReadableStreamReadResult<Uint8Array>;
          try {
            result = await reader.read();
          } catch {
            for (const bytes of translator.fail(
              'IBM Bob stopped responding before it finished.',
            ))
              controller.enqueue(bytes);
            controller.close();
            return;
          }
          const out: Uint8Array[] = [];
          const relay = (event: SseEvent): void => {
            if (event.comment) {
              if (!translator.done) out.push(SSE_KEEPALIVE);
              return;
            }
            out.push(...translator.push(event.data));
          };
          if (result.done) {
            for (const event of sse.end()) relay(event);
            out.push(...translator.end());
          } else {
            for (const event of sse.push(result.value)) relay(event);
            if (sse.overflowed)
              out.push(
                ...translator.fail(
                  'IBM Bob sent a stream event larger than this app accepts.',
                ),
              );
          }
          for (const bytes of out) controller.enqueue(bytes);
          if (result.done || translator.done) {
            if (!result.done) await reader.cancel().catch(() => {});
            controller.close();
            return;
          }
          if (out.length > 0) return;
        }
      },
      async cancel(reason): Promise<void> {
        await reader.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
}
