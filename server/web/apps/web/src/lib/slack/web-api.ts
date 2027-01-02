import 'server-only';

const SLACK_API_ORIGIN = 'https://slack.com/api';

export const SLACK_API_DEFAULT_TIMEOUT_MS = 5_000;

export const SLACK_DISPATCH_METADATA_EVENT_TYPE = 'canopy_slack_dispatch';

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
  readonly fetch?: typeof fetch;
}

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

export function isPermanentSlackError(error: string): boolean {
  return PERMANENT_SLACK_ERRORS.has(error);
}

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

export interface SlackMrkdwnText {
  readonly type: 'mrkdwn';
  readonly text: string;
  readonly verbatim: boolean;
}

export type SlackContextElement =
  | {
      readonly type: 'image';
      readonly image_url: string;
      readonly alt_text: string;
    }
  | SlackMrkdwnText;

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
    readonly blocks?: readonly SlackMessageBlock[];
    readonly username?: string;
    readonly iconUrl?: string;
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
      username: message.username,
      icon_url: message.iconUrl,
      thread_ts: message.threadTs,
      metadata: message.metadata,
      unfurl_links: false,
      unfurl_media: false,
    },
    options,
  );
}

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

export const SLACK_AGENT_SESSION_STATUS_METHOD = 'agents.sessions.setStatus';

export const SLACK_AGENT_SESSION_PROCESSING = 'processing';
export const SLACK_AGENT_SESSION_ACTIVE = 'active';

export type SlackAgentSessionStatus =
  | typeof SLACK_AGENT_SESSION_PROCESSING
  | typeof SLACK_AGENT_SESSION_ACTIVE;

export const SLACK_AGENT_SESSION_TITLE_MAX = 200;

const SLACK_AGENT_SESSION_UNAVAILABLE_ERRORS: ReadonlySet<string> = new Set([
  'feature_disabled',
  'no_permission',
  'not_authorized',
  'method_not_supported_for_channel_type',
  'thread_ts_not_allowed',
]);

export function isSlackAgentSessionUnavailable(error: string): boolean {
  return SLACK_AGENT_SESSION_UNAVAILABLE_ERRORS.has(error);
}

export interface SlackAgentSessionStatusTarget {
  readonly channel: string;
  readonly threadTs: string;
  readonly status: SlackAgentSessionStatus;
  readonly title?: string;
}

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

export interface SlackAppIdentity {
  readonly botUserId: string;
  readonly appId?: string;
}

export function isSlackAppMessage(
  message: Record<string, unknown>,
  app: SlackAppIdentity,
): boolean {
  if (typeof message.user === 'string') return message.user === app.botUserId;
  if (app.appId === undefined || message.subtype !== 'bot_message')
    return false;
  const profile = message.bot_profile;
  return (
    message.app_id === app.appId ||
    (isRecord(profile) && profile.app_id === app.appId)
  );
}

function namesNoAuthor(message: Record<string, unknown>): boolean {
  const profile = message.bot_profile;
  return (
    typeof message.user !== 'string' &&
    typeof message.app_id !== 'string' &&
    !(isRecord(profile) && typeof profile.app_id === 'string')
  );
}

function hasKey(
  message: unknown,
  app: SlackAppIdentity,
  key: string,
): message is Record<string, unknown> {
  if (!isRecord(message)) return false;
  if (
    !isSlackAppMessage(message, app) &&
    !(app.appId !== undefined && namesNoAuthor(message))
  )
    return false;
  const metadata = message.metadata;
  if (!isRecord(metadata)) return false;
  if (metadata.event_type !== SLACK_DISPATCH_METADATA_EVENT_TYPE) return false;
  const payload = metadata.event_payload;
  return isRecord(payload) && payload.key === key;
}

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

export interface SlackKeyedMessageTarget extends SlackAppIdentity {
  readonly channel: string;
  readonly threadTs?: string;
  readonly key: string;
  readonly oldest?: string;
  readonly latest?: string;
}

export interface SlackKeyedMessageOptions extends SlackApiOptions {
  readonly pageLimit?: number;
  readonly maxPages?: number;
}

export type SlackKeyedMessageResult =
  | {
      readonly found: true;
      readonly ts: string | null;
      readonly text?: string;
      readonly blocks?: readonly unknown[];
    }
  | { readonly found: false }
  | { readonly incomplete: true }
  | { readonly error: string; readonly retryAfterMs?: number };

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
      target.threadTs === undefined
        ? 'conversations.history'
        : 'conversations.replies',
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
        hasKey(message, target, target.key),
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

export async function findBotMessageWithKey(
  token: string,
  target: {
    readonly channel: string;
    readonly threadTs: string;
    readonly botUserId: string;
    readonly key: string;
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

export type SlackThreadPageResult =
  | {
      readonly ok: true;
      readonly messages: readonly Record<string, unknown>[];
      readonly hasMore: boolean;
      readonly nextCursor: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly retryAfterMs?: number;
    };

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

export function userInfo(
  token: string,
  user: string,
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  return callSlackApi(token, 'users.info', { user }, options);
}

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

export function conversationInfo(
  token: string,
  channel: string,
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  return callSlackApi(token, 'conversations.info', { channel }, options);
}

export function joinedConversations(
  token: string,
  page: { readonly limit: number; readonly cursor?: string },
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  return callSlackApi(
    token,
    'users.conversations',
    {
      types: 'public_channel,private_channel',
      limit: page.limit,
      cursor: page.cursor,
    },
    options,
  );
}

export function publicChannels(
  token: string,
  page: { readonly limit: number; readonly cursor?: string },
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  return callSlackApi(
    token,
    'conversations.list',
    {
      types: 'public_channel',
      exclude_archived: true,
      limit: page.limit,
      cursor: page.cursor,
    },
    options,
  );
}

export function fileInfo(
  token: string,
  file: string,
  options?: SlackApiOptions,
): Promise<SlackApiResult> {
  return callSlackApi(token, 'files.info', { file, count: 0 }, options);
}

export const SLACK_FILE_DOWNLOAD_MAX_REDIRECTS = 3;
export const SLACK_FILE_DOWNLOAD_TIMEOUT_MS = 10_000;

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
      readonly contentType: string;
    }
  | {
      readonly ok: false;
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
