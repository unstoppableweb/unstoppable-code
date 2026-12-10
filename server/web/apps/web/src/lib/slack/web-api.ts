// ---------------------------------------------------------------------------
// A small Slack Web API client for the bot workers (CAN-7607, reused by the
// reply worker, CAN-7608). Every call posts `application/x-www-form-urlencoded`
// with the bot token as a bearer, because every method accepts that form and
// not every read accepts JSON; structured values are JSON-encoded into their
// field. It never throws and never logs tokens or text.
//
// Errors split two ways, and callers depend on it:
// - `request_failed` (network error, timeout, unreadable body): delivery is
//   unknown. Slack may have accepted the call.
// - every other error: Slack definitely refused it. (The reply worker also
//   reads `unknown_error`, `internal_error` and `fatal_error` as unknown.)
// `ratelimited` (HTTP 429 or the body's own error) carries `Retry-After` in
// milliseconds when Slack sent one.
// ---------------------------------------------------------------------------

import 'server-only';

const SLACK_API_ORIGIN = 'https://slack.com/api';

export const SLACK_API_DEFAULT_TIMEOUT_MS = 5_000;

/** The metadata `event_type` the bot workers tag their in-thread posts with. */
export const SLACK_DISPATCH_METADATA_EVENT_TYPE = 'canopy_slack_dispatch';

/**
 * A keyed read's default page size and depth: one Tier 1 page (CAN-7749).
 * Outside the Marketplace `conversations.replies` allows about one call a
 * minute and 15 messages a page, so a second page inside the same minute
 * always gets a 429. The reply read-back passes its own limits.
 */
const REPLIES_PAGE_LIMIT = 15;
const REPLIES_MAX_PAGES = 1;

export type SlackApiParamValue = string | number | boolean | object | undefined;

export type SlackApiResult =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly error: string;
      readonly retryAfterMs?: number;
    };

export interface SlackApiOptions {
  readonly timeoutMs?: number;
  /** Replaced only in tests. */
  readonly fetch?: typeof fetch;
}

/** Whether `error` leaves delivery unknown: Slack may have accepted the call. */
export function isUnknownSlackDelivery(error: string): boolean {
  return error === 'request_failed';
}

const PERMANENT_SLACK_ERRORS: ReadonlySet<string> = new Set([
  'channel_not_found',
  'not_in_channel',
  'is_archived',
  'user_not_in_channel',
  'thread_not_found',
  'message_not_found',
  'restricted_action',
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'account_inactive',
  'missing_scope',
]);

/** Whether a retry can't help: the channel, thread, token or scope is wrong. */
export function isPermanentSlackError(error: string): boolean {
  return PERMANENT_SLACK_ERRORS.has(error);
}

/**
 * Whether an edit can never land: a permanent error, or Slack refusing to
 * edit that message at all (slack work tracking's status card).
 */
export function isPermanentSlackEditError(error: string): boolean {
  return (
    isPermanentSlackError(error) ||
    error === 'cant_update_message' ||
    error === 'edit_window_closed'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function encodeParams(
  params: Readonly<Record<string, SlackApiParamValue>>,
): string {
  const form = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined) continue;
    form.set(
      name,
      typeof value === 'object' ? JSON.stringify(value) : String(value),
    );
  }
  return form.toString();
}

function retryAfterMsOf(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (header === null) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0
    ? Math.ceil(seconds * 1000)
    : undefined;
}

/** Calls one Web API method. Never throws. */
export async function callSlackApi(
  token: string,
  method: string,
  params: Readonly<Record<string, SlackApiParamValue>>,
  options: SlackApiOptions = {},
): Promise<SlackApiResult> {
  const doFetch = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(`${SLACK_API_ORIGIN}/${method}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
      body: encodeParams(params),
      signal: AbortSignal.timeout(
        options.timeoutMs ?? SLACK_API_DEFAULT_TIMEOUT_MS,
      ),
    });
  } catch {
    return { ok: false, error: 'request_failed' };
  }
  if (response.status === 429) {
    const retryAfterMs = retryAfterMsOf(response);
    return {
      ok: false,
      error: 'ratelimited',
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, error: 'request_failed' };
  }
  if (!isRecord(body) || typeof body.ok !== 'boolean') {
    return { ok: false, error: 'request_failed' };
  }
  if (body.ok) return { ok: true, body };
  const error = typeof body.error === 'string' ? body.error : 'unknown_error';
  const retryAfterMs =
    error === 'ratelimited' ? retryAfterMsOf(response) : undefined;
  return {
    ok: false,
    error,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

/** Slack message metadata a bot worker attaches to an in-thread post. */
export interface SlackDispatchMetadata {
  readonly event_type: typeof SLACK_DISPATCH_METADATA_EVENT_TYPE;
  readonly event_payload: { readonly key: string };
}

export function slackDispatchMetadata(key: string): SlackDispatchMetadata {
  return {
    event_type: SLACK_DISPATCH_METADATA_EVENT_TYPE,
    event_payload: { key },
  };
}

/** A mrkdwn text object; `verbatim` keeps Slack from linking names. */
export interface SlackMrkdwnText {
  readonly type: 'mrkdwn';
  readonly text: string;
  readonly verbatim: boolean;
}

/** One element of a context block: a small image or mrkdwn text. */
export type SlackContextElement =
  | {
      readonly type: 'image';
      readonly image_url: string;
      readonly alt_text: string;
    }
  | SlackMrkdwnText;

/** The blocks a bot worker posts (CAN-9800): a context line and sections. */
export type SlackMessageBlock =
  | {
      readonly type: 'context';
      readonly elements: readonly SlackContextElement[];
    }
  | { readonly type: 'section'; readonly text: SlackMrkdwnText };

export function postMessage(
  token: string,
  message: {
    readonly channel: string;
    readonly text: string;
    readonly threadTs?: string;
    readonly metadata?: SlackDispatchMetadata;
    /** With blocks, `text` is the notification and search fallback. */
    readonly blocks?: readonly SlackMessageBlock[];
  },
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  return callSlackApi(
    token,
    'chat.postMessage',
    {
      channel: message.channel,
      text: message.text,
      blocks: message.blocks,
      thread_ts: message.threadTs,
      metadata: message.metadata,
      unfurl_links: false,
      unfurl_media: false,
    },
    options,
  );
}

/**
 * Edits one of the bot's own messages (`chat.update`; `chat:write` covers
 * them). It sends no `metadata`, so the message keeps its keyed metadata and
 * a later keyed read still finds it. Repeating an edit with the same text is
 * safe. Slack keeps a message's old blocks unless the edit sends new ones.
 */
export function updateMessage(
  token: string,
  message: {
    readonly channel: string;
    readonly ts: string;
    readonly text: string;
    readonly blocks?: readonly SlackMessageBlock[];
  },
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  return callSlackApi(
    token,
    'chat.update',
    {
      channel: message.channel,
      ts: message.ts,
      text: message.text,
      blocks: message.blocks,
    },
    options,
  );
}

export function postEphemeral(
  token: string,
  message: {
    readonly channel: string;
    readonly user: string;
    readonly text: string;
    readonly threadTs?: string;
  },
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  return callSlackApi(
    token,
    'chat.postEphemeral',
    {
      channel: message.channel,
      user: message.user,
      text: message.text,
      thread_ts: message.threadTs,
    },
    options,
  );
}

/** Adds a reaction; one already there counts as added. */
export async function addReaction(
  token: string,
  target: {
    readonly channel: string;
    readonly timestamp: string;
    readonly name: string;
  },
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  const result = await callSlackApi(
    token,
    'reactions.add',
    {
      channel: target.channel,
      timestamp: target.timestamp,
      name: target.name,
    },
    options,
  );
  if (!result.ok && result.error === 'already_reacted') {
    return { ok: true, body: {} };
  }
  return result;
}

/**
 * Slack's agent-session status method (CAN-8124). It needs only `chat:write`,
 * works in DMs with the app and in channel threads, and never clears itself
 * when the bot posts: the caller sets `active` again. Slack moves a session
 * left in `processing` back to `active` after one hour.
 */
export const SLACK_AGENT_SESSION_STATUS_METHOD = 'agents.sessions.setStatus';

/** The two agent-session statuses the bot workers set. */
export const SLACK_AGENT_SESSION_PROCESSING = 'processing';
export const SLACK_AGENT_SESSION_ACTIVE = 'active';

export type SlackAgentSessionStatus =
  | typeof SLACK_AGENT_SESSION_PROCESSING
  | typeof SLACK_AGENT_SESSION_ACTIVE;

/** Slack's limit on a new session's title, in characters. */
export const SLACK_AGENT_SESSION_TITLE_MAX = 200;

/**
 * Errors that mean the agent view isn't available here (a free plan, or the
 * view off): normal, so the workers log them quietly or not at all.
 */
const SLACK_AGENT_SESSION_UNAVAILABLE_ERRORS: ReadonlySet<string> = new Set([
  'feature_disabled',
  'no_permission',
  'not_authorized',
  'method_not_supported_for_channel_type',
  'thread_ts_not_allowed',
]);

/** Whether a failed status call only means the agent view is unavailable. */
export function isSlackAgentSessionUnavailable(error: string): boolean {
  return SLACK_AGENT_SESSION_UNAVAILABLE_ERRORS.has(error);
}

export interface SlackAgentSessionStatusTarget {
  readonly channel: string;
  readonly threadTs: string;
  readonly status: SlackAgentSessionStatus;
  /** Used only when Slack creates the session; ignored afterwards. */
  readonly title?: string;
}

/**
 * Sets a thread's agent-session status. Never throws, never retries
 * (`ratelimited` included) and logs nothing; a timeout is a failure.
 */
export function setAgentSessionStatus(
  token: string,
  target: SlackAgentSessionStatusTarget,
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  return callSlackApi(
    token,
    SLACK_AGENT_SESSION_STATUS_METHOD,
    {
      channel_id: target.channel,
      thread_ts: target.threadTs,
      status: target.status,
      title: target.title,
    },
    options,
  );
}

function hasKey(message: unknown, botUserId: string, key: string): boolean {
  if (!isRecord(message)) return false;
  if (message.user !== botUserId) return false;
  const metadata = message.metadata;
  if (!isRecord(metadata)) return false;
  if (metadata.event_type !== SLACK_DISPATCH_METADATA_EVENT_TYPE) return false;
  const payload = metadata.event_payload;
  return isRecord(payload) && payload.key === key;
}

/** Removes a reaction; one already gone counts as removed. */
export async function removeReaction(
  token: string,
  target: {
    readonly channel: string;
    readonly timestamp: string;
    readonly name: string;
  },
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  const result = await callSlackApi(
    token,
    'reactions.remove',
    {
      channel: target.channel,
      timestamp: target.timestamp,
      name: target.name,
    },
    options,
  );
  if (!result.ok && result.error === 'no_reaction') {
    return { ok: true, body: {} };
  }
  return result;
}

/** Where to look for a keyed bot message, and how far. */
export interface SlackKeyedMessageTarget {
  readonly channel: string;
  readonly threadTs: string;
  readonly botUserId: string;
  readonly key: string;
  /** Slack `ts` bounds of the window, inclusive; the whole thread without. */
  readonly oldest?: string;
  readonly latest?: string;
}

export interface SlackKeyedMessageOptions extends SlackApiOptions {
  readonly pageLimit?: number;
  readonly maxPages?: number;
}

/**
 * A keyed read's answer. `found: false` only when the read reached the end
 * of the window; stopping at the page cap with more pages left is
 * `incomplete`, never "not found".
 */
export type SlackKeyedMessageResult =
  | {
      readonly found: true;
      readonly ts: string | null;
      /** The message's current text as Slack returns it (escaped mrkdwn). */
      readonly text?: string;
      /** Its blocks as Slack returns them, when it has any. */
      readonly blocks?: readonly unknown[];
    }
  | { readonly found: false }
  | { readonly incomplete: true }
  | { readonly error: string; readonly retryAfterMs?: number };

/**
 * Finds the bot's own message carrying `key` in the thread: it must match
 * the bot user as well as the metadata key, so another app's message with
 * the same key never counts.
 */
export async function findKeyedBotMessage(
  token: string,
  target: SlackKeyedMessageTarget,
  options: SlackKeyedMessageOptions = {},
): Promise<SlackKeyedMessageResult> {
  const pageLimit = options.pageLimit ?? REPLIES_PAGE_LIMIT;
  const maxPages = options.maxPages ?? REPLIES_MAX_PAGES;
  const apiOptions: SlackApiOptions = {
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  };
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await callSlackApi(
      token,
      'conversations.replies',
      {
        channel: target.channel,
        ts: target.threadTs,
        limit: pageLimit,
        include_all_metadata: true,
        oldest: target.oldest,
        latest: target.latest,
        inclusive:
          target.oldest !== undefined || target.latest !== undefined
            ? true
            : undefined,
        cursor,
      },
      apiOptions,
    );
    if (!result.ok) {
      return {
        error: result.error,
        ...(result.retryAfterMs === undefined
          ? {}
          : { retryAfterMs: result.retryAfterMs }),
      };
    }
    const messages = result.body.messages;
    if (Array.isArray(messages)) {
      const match = messages.find((message) =>
        hasKey(message, target.botUserId, target.key),
      );
      if (match !== undefined) {
        const ts =
          isRecord(match) && typeof match.ts === 'string' ? match.ts : null;
        const text =
          isRecord(match) && typeof match.text === 'string'
            ? match.text
            : undefined;
        const blocks =
          isRecord(match) && Array.isArray(match.blocks)
            ? match.blocks
            : undefined;
        return {
          found: true,
          ts,
          ...(text === undefined ? {} : { text }),
          ...(blocks === undefined ? {} : { blocks }),
        };
      }
    }
    const metadata = result.body.response_metadata;
    const next =
      isRecord(metadata) && typeof metadata.next_cursor === 'string'
        ? metadata.next_cursor
        : '';
    if (next === '') return { found: false };
    cursor = next;
  }
  return { incomplete: true };
}

/**
 * Whether the bot already posted a message carrying `key` in the thread, so
 * a retry doesn't post it twice. Reads one page of 15 replies from `oldest`
 * (the mention, which the greeting follows; CAN-7749); a read that stops at
 * that cap answers `not_found`, as it always has.
 */
export async function findBotMessageWithKey(
  token: string,
  target: {
    readonly channel: string;
    readonly threadTs: string;
    readonly botUserId: string;
    readonly key: string;
    /** Slack `ts` to read from, inclusive; the thread's start without. */
    readonly oldest?: string;
  },
  options?: SlackApiOptions,
): Promise<
  'found' | 'not_found' | { readonly error: string; retryAfterMs?: number }
> {
  const result = await findKeyedBotMessage(token, target, options);
  if ('found' in result) return result.found ? 'found' : 'not_found';
  if ('incomplete' in result) return 'not_found';
  return result;
}

// ---------------------------------------------------------------------------
// Thread context reads (CAN-7749). Only `conversations.replies` spends the
// workspace's shared budget (`replies-budget.ts`); `users.info` and
// `files.info` keep their normal tiers, and a file download isn't a Web API
// method.
// ---------------------------------------------------------------------------

/** One page of a thread, as Slack returned it. */
export type SlackThreadPageResult =
  | {
      readonly ok: true;
      readonly messages: readonly Record<string, unknown>[];
      readonly hasMore: boolean;
      /** Empty when Slack gave none. */
      readonly nextCursor: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly retryAfterMs?: number;
    };

/**
 * One page of `conversations.replies` for the thread `threadTs`, bounded at
 * `latest` (inclusive). The caller has claimed the budget.
 */
export async function readThreadPage(
  token: string,
  target: {
    readonly channel: string;
    readonly threadTs: string;
    readonly latest: string;
    readonly limit: number;
    readonly cursor?: string;
  },
  options?: SlackApiOptions,
): Promise<SlackThreadPageResult> {
  const result = await callSlackApi(
    token,
    'conversations.replies',
    {
      channel: target.channel,
      ts: target.threadTs,
      latest: target.latest,
      inclusive: true,
      limit: target.limit,
      cursor: target.cursor,
    },
    options,
  );
  if (!result.ok) return result;
  const raw = result.body.messages;
  const messages = Array.isArray(raw) ? raw.filter(isRecord) : [];
  const metadata = result.body.response_metadata;
  const nextCursor =
    isRecord(metadata) && typeof metadata.next_cursor === 'string'
      ? metadata.next_cursor
      : '';
  return {
    ok: true,
    messages,
    hasMore: result.body.has_more === true || nextCursor !== '',
    nextCursor,
  };
}

/** `users.info` for one user; needs `users:read`. */
export function userInfo(
  token: string,
  user: string,
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  return callSlackApi(token, 'users.info', { user }, options);
}

/**
 * One page of `conversations.members` (CAN-9802); needs `channels:read` for
 * a public channel and `groups:read` for a private one.
 */
export function conversationMembers(
  token: string,
  page: {
    readonly channel: string;
    readonly limit: number;
    readonly cursor?: string;
  },
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  return callSlackApi(
    token,
    'conversations.members',
    { channel: page.channel, limit: page.limit, cursor: page.cursor },
    options,
  );
}

/** `files.info` for one file; needs `files:read`. */
export function fileInfo(
  token: string,
  file: string,
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  return callSlackApi(token, 'files.info', { file, count: 0 }, options);
}

/** The redirects a download follows by hand. */
export const SLACK_FILE_DOWNLOAD_MAX_REDIRECTS = 3;
export const SLACK_FILE_DOWNLOAD_TIMEOUT_MS = 10_000;

/**
 * Whether `url` is a host the bot token may go to: `files.slack.com`, or
 * (after a redirect) a host under `.slack-files.com`, matched on the dot so
 * `evilslack-files.com` fails. `https` only.
 */
export function isSlackFileHost(url: URL, hop: number): boolean {
  if (url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  if (url.port !== '') return false;
  const host = url.hostname.toLowerCase();
  if (host === 'files.slack.com') return true;
  return hop > 0 && host.endsWith('.slack-files.com');
}

export type SlackFileDownloadResult =
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      /** The last response's `content-type`, lowercased, or empty. */
      readonly contentType: string;
    }
  | {
      readonly ok: false;
      /**
       * `host_refused` (a hop off Slack, not https, or too many redirects),
       * `too_large` (over `maxBytes`), `http_error` (a non-2xx answer), or
       * `request_failed` (network error or timeout).
       */
      readonly error:
        | 'host_refused'
        | 'too_large'
        | 'http_error'
        | 'request_failed';
    };

async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | 'too_large'> {
  const body = response.body;
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return 'too_large';
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Downloads a Slack file with the bot token. Every hop must pass
 * `isSlackFileHost`; redirects are followed by hand so the token never goes
 * anywhere else; the body stops at `maxBytes` plus one byte whatever Slack
 * declared. Never throws, and no error carries the URL, which holds the
 * file's id and name.
 */
export async function downloadSlackFile(
  token: string,
  url: string,
  options: {
    readonly maxBytes: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly fetch?: typeof fetch;
  },
): Promise<SlackFileDownloadResult> {
  const doFetch = options.fetch ?? fetch;
  const timeout = AbortSignal.timeout(
    options.timeoutMs ?? SLACK_FILE_DOWNLOAD_TIMEOUT_MS,
  );
  const signal =
    options.signal === undefined
      ? timeout
      : AbortSignal.any([timeout, options.signal]);
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    return { ok: false, error: 'host_refused' };
  }
  for (let hop = 0; hop <= SLACK_FILE_DOWNLOAD_MAX_REDIRECTS; hop += 1) {
    if (!isSlackFileHost(current, hop)) {
      return { ok: false, error: 'host_refused' };
    }
    let response: Response;
    try {
      response = await doFetch(current.toString(), {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
        redirect: 'manual',
        signal,
      });
    } catch {
      return { ok: false, error: 'request_failed' };
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (location === null) return { ok: false, error: 'http_error' };
      try {
        current = new URL(location, current);
      } catch {
        return { ok: false, error: 'host_refused' };
      }
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: 'http_error' };
    }
    try {
      const bytes = await readCapped(response, options.maxBytes);
      if (bytes === 'too_large') return { ok: false, error: 'too_large' };
      return {
        ok: true,
        bytes,
        contentType: (response.headers.get('content-type') ?? '').toLowerCase(),
      };
    } catch {
      return { ok: false, error: 'request_failed' };
    }
  }
  return { ok: false, error: 'host_refused' };
}
