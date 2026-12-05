// ---------------------------------------------------------------------------
// Discord's REST API, as the Discord adapter calls it (CAN-9007). One call is
// one request with a deadline, answered as a typed result that never throws:
// the core reads `ratelimited` with `retryAfterMs`, and every other failure
// as a short code (`network`, `timeout`, `http_<status>` or
// `http_<status>:<discord code>`) that never carries a token, a URL or text.
// The fetch implementation is injected so the goldens run with no network.
// ---------------------------------------------------------------------------

import { CHANNEL_RATE_LIMITED } from '@/lib/messaging-channels/core/contract';

export const DISCORD_API_BASE = 'https://discord.com/api/v10';

/** One REST call's deadline. The core's own call timeout is 5 seconds. */
export const DISCORD_REST_TIMEOUT_MS = 4_000;

export type DiscordFetch = (
  input: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly signal: AbortSignal;
  },
) => Promise<Response>;

/** How a call authenticates: as the bot, or not at all (interaction webhooks). */
export type DiscordAuth =
  | { readonly kind: 'bot'; readonly token: string }
  | { readonly kind: 'none' };

export type DiscordRestResult =
  | { readonly ok: true; readonly status: number; readonly body: unknown }
  | {
      readonly ok: false;
      readonly error: string;
      readonly status: number | null;
      readonly code: number | null;
      readonly retryAfterMs?: number;
    };

export interface DiscordRestRequest {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** The path under the API base, starting with `/`. */
  readonly path: string;
  readonly auth: DiscordAuth;
  readonly body?: unknown;
  readonly timeoutMs?: number;
}

function numberField(value: unknown, name: string): number | null {
  if (typeof value !== 'object' || value === null) return null;
  const field: unknown = Reflect.get(value, name);
  return typeof field === 'number' && Number.isFinite(field) ? field : null;
}

/** Discord's `retry_after` is in seconds, possibly fractional. */
function retryAfterMsOf(body: unknown, headers: Headers): number | undefined {
  const fromBody = numberField(body, 'retry_after');
  if (fromBody !== null && fromBody >= 0) return Math.ceil(fromBody * 1000);
  const header = Number(headers.get('retry-after'));
  return Number.isFinite(header) && header >= 0
    ? Math.ceil(header * 1000)
    : undefined;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === '') return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return null;
  }
}

/** One Discord REST call. Never throws. */
export async function discordRest(
  fetchImpl: DiscordFetch,
  request: DiscordRestRequest,
): Promise<DiscordRestResult> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    request.timeoutMs ?? DISCORD_REST_TIMEOUT_MS,
  );
  const headers: Record<string, string> = {
    'User-Agent': 'DiscordBot (https://discord.com, 10)',
  };
  if (request.auth.kind === 'bot')
    headers.Authorization = `Bot ${request.auth.token}`;
  if (request.body !== undefined) headers['Content-Type'] = 'application/json';
  let response: Response;
  try {
    response = await fetchImpl(`${DISCORD_API_BASE}${request.path}`, {
      method: request.method,
      headers,
      ...(request.body === undefined
        ? {}
        : { body: JSON.stringify(request.body) }),
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timer);
    return {
      ok: false,
      error: controller.signal.aborted ? 'timeout' : 'network',
      status: null,
      code: null,
    };
  }
  let body: unknown;
  try {
    body = await readJson(response);
  } catch {
    body = null;
  } finally {
    clearTimeout(timer);
  }
  if (response.ok) return { ok: true, status: response.status, body };
  if (response.status === 429) {
    const retryAfterMs = retryAfterMsOf(body, response.headers);
    return {
      ok: false,
      error: CHANNEL_RATE_LIMITED,
      status: 429,
      code: null,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }
  const code = numberField(body, 'code');
  return {
    ok: false,
    error:
      code === null
        ? `http_${response.status}`
        : `http_${response.status}:${code}`,
    status: response.status,
    code,
  };
}

/** A Discord snowflake: an unsigned 64-bit id in decimal. */
export function isDiscordSnowflake(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9]{1,20}$/.test(value);
}

/** The id field of a JSON object, when it is a snowflake. */
export function snowflakeField(value: unknown, name: string): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const field: unknown = Reflect.get(value, name);
  return isDiscordSnowflake(field) ? field : null;
}
