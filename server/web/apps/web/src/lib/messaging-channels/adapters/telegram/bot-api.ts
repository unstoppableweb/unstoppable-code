// ---------------------------------------------------------------------------
// The Telegram Bot API calls the adapter makes (CAN-9005), called directly:
// the CAN-9002 spike found `@chat-adapter/telegram` can't verify or parse
// without its own state layer, and it renders MarkdownV2 rather than HTML.
//
// Every call returns a typed result and never throws. Telegram's errors map
// to a few stable codes the core classifies (`telegramFailureClass`): a 429
// is the core's rate limit with Telegram's `retry_after`; a request Telegram
// answered with 400, 401, 403 or 404 can never land; anything that didn't
// get an answer may have been delivered.
//
// Sends to one chat are paced in this process: about one message a second in
// a private chat and three seconds apart in a group (Telegram's 20 a minute),
// so a long reply's parts don't trip the limit. Pods pace independently;
// Telegram's 429 covers the rest.
// ---------------------------------------------------------------------------

import {
  CHANNEL_RATE_LIMITED,
  type ChannelCallResult,
  type ChannelFailureClass,
} from '@/lib/messaging-channels/core/contract';

/** The bot's credential: its token and identity, from configuration. */
export interface TelegramCredential {
  readonly token: string;
  readonly botId: string;
  readonly username: string;
}

/** How long one Bot API call may take before it reads as unanswered. */
export const TELEGRAM_CALL_TIMEOUT_MS = 10_000;
/** The gap between two sends to one private chat. */
export const TELEGRAM_PRIVATE_SEND_GAP_MS = 1_000;
/** The gap between two sends to one group: 20 a minute. */
export const TELEGRAM_GROUP_SEND_GAP_MS = 3_000;
/** How many chats the pacing map holds before idle ones are forgotten. */
const PACING_PRUNE_AT = 256;
/** Longest pacing wait before a send goes anyway and lets Telegram decide. */
const MAX_PACING_WAIT_MS = 15_000;

/** The error codes a call reports. */
export const TELEGRAM_ERRORS = {
  badRequest: 'telegram_bad_request',
  unauthorized: 'telegram_unauthorized',
  forbidden: 'telegram_forbidden',
  notFound: 'telegram_not_found',
  serverError: 'telegram_server_error',
  network: 'telegram_network',
  malformed: 'telegram_malformed_response',
  notModified: 'telegram_not_modified',
} as const;

const PERMANENT: ReadonlySet<string> = new Set([
  TELEGRAM_ERRORS.badRequest,
  TELEGRAM_ERRORS.unauthorized,
  TELEGRAM_ERRORS.forbidden,
  TELEGRAM_ERRORS.notFound,
]);

const UNKNOWN_DELIVERY: ReadonlySet<string> = new Set([
  TELEGRAM_ERRORS.serverError,
  TELEGRAM_ERRORS.network,
  TELEGRAM_ERRORS.malformed,
]);

/** How the core should read a failed call. */
export function telegramFailureClass(error: string): ChannelFailureClass {
  if (PERMANENT.has(error)) return 'permanent';
  if (UNKNOWN_DELIVERY.has(error)) return 'unknown';
  return 'transient';
}

export function isTelegramPermanent(error: string): boolean {
  return PERMANENT.has(error);
}

export function isTelegramUnknownDelivery(error: string): boolean {
  return UNKNOWN_DELIVERY.has(error);
}

export interface TelegramBotApiDeps {
  readonly fetch: typeof fetch;
  /** `https://api.telegram.org`, or a test double's. */
  readonly baseUrl: string;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
}

/** Where a message goes: a chat, and a topic in it. */
export interface TelegramDestination {
  readonly chatId: string;
  /** A topic's id; absent outside topics. */
  readonly topicId?: number;
  /** Whether the chat is a group, for pacing. */
  readonly group: boolean;
}

export interface TelegramBotApi {
  sendMessage(
    credential: TelegramCredential,
    to: TelegramDestination,
    html: string,
    replyTo: number | null,
  ): Promise<ChannelCallResult>;
  editMessageText(
    credential: TelegramCredential,
    chatId: string,
    messageId: number,
    html: string,
  ): Promise<ChannelCallResult>;
  sendTyping(
    credential: TelegramCredential,
    to: TelegramDestination,
  ): Promise<ChannelCallResult>;
  /** Sets the bot's one reaction on a message; null removes it. */
  setReaction(
    credential: TelegramCredential,
    chatId: string,
    messageId: number,
    emoji: string | null,
  ): Promise<ChannelCallResult>;
  /**
   * A private chat's person as Telegram names them now: `@username`, else
   * their first name; null when Telegram doesn't say.
   */
  chatName(
    credential: TelegramCredential,
    chatId: string,
  ): Promise<string | null>;
}

function errorFor(status: number, description: string): string {
  if (status === 400 && /message is not modified/i.test(description))
    return TELEGRAM_ERRORS.notModified;
  if (status === 400) return TELEGRAM_ERRORS.badRequest;
  if (status === 401) return TELEGRAM_ERRORS.unauthorized;
  if (status === 403) return TELEGRAM_ERRORS.forbidden;
  if (status === 404) return TELEGRAM_ERRORS.notFound;
  if (status >= 500) return TELEGRAM_ERRORS.serverError;
  return TELEGRAM_ERRORS.badRequest;
}

function readNumber(value: unknown, key: string): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const field: unknown = Reflect.get(value, key);
  return typeof field === 'number' && Number.isFinite(field)
    ? field
    : undefined;
}

function readString(value: unknown, key: string): string {
  if (typeof value !== 'object' || value === null) return '';
  const field: unknown = Reflect.get(value, key);
  return typeof field === 'string' ? field : '';
}

export function createTelegramBotApi(deps: TelegramBotApiDeps): TelegramBotApi {
  const timeoutMs = deps.timeoutMs ?? TELEGRAM_CALL_TIMEOUT_MS;
  // When each chat may next be sent to, the send ahead of it, and how many
  // sends are queued on it.
  const pacing = new Map<
    string,
    { at: number; tail: Promise<void>; pending: number }
  >();

  /** Forgets chats with nothing queued whose gap has passed. */
  function pruneIdle(): void {
    if (pacing.size < PACING_PRUNE_AT) return;
    const now = deps.now();
    for (const [chatId, entry] of pacing)
      if (entry.pending === 0 && entry.at <= now) pacing.delete(chatId);
  }

  async function call(
    credential: TelegramCredential,
    method: string,
    body: Record<string, unknown>,
  ): Promise<ChannelCallResult> {
    const answered = await request(credential, method, body);
    if (!answered.ok) return answered;
    const messageId = readNumber(answered.result, 'message_id');
    return {
      ok: true,
      ref: messageId === undefined ? null : String(messageId),
    };
  }

  async function request(
    credential: TelegramCredential,
    method: string,
    body: Record<string, unknown>,
  ): Promise<
    | { readonly ok: true; readonly result: unknown }
    | Extract<ChannelCallResult, { ok: false }>
  > {
    let response: Response;
    try {
      response = await deps.fetch(
        `${deps.baseUrl}/bot${credential.token}/${method}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error',
        },
      );
    } catch {
      return { ok: false, error: TELEGRAM_ERRORS.network };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        ok: false,
        error:
          response.status >= 500
            ? TELEGRAM_ERRORS.serverError
            : TELEGRAM_ERRORS.malformed,
      };
    }
    if (
      typeof payload === 'object' &&
      payload !== null &&
      Reflect.get(payload, 'ok') === true
    )
      return { ok: true, result: Reflect.get(payload, 'result') };
    const status = readNumber(payload, 'error_code') ?? response.status;
    if (status === 429) {
      const parameters: unknown =
        typeof payload === 'object' && payload !== null
          ? Reflect.get(payload, 'parameters')
          : undefined;
      const retryAfter = readNumber(parameters, 'retry_after');
      return {
        ok: false,
        error: CHANNEL_RATE_LIMITED,
        ...(retryAfter === undefined
          ? {}
          : { retryAfterMs: Math.ceil(retryAfter * 1_000) }),
      };
    }
    return {
      ok: false,
      error: errorFor(status, readString(payload, 'description')),
    };
  }

  /** Runs `send` once the chat's pacing allows, in order per chat. */
  function paced(
    to: TelegramDestination,
    send: () => Promise<ChannelCallResult>,
  ): Promise<ChannelCallResult> {
    pruneIdle();
    const entry = pacing.get(to.chatId) ?? {
      at: 0,
      tail: Promise.resolve(),
      pending: 0,
    };
    entry.pending += 1;
    const run = entry.tail.then(async () => {
      const wait = Math.min(entry.at - deps.now(), MAX_PACING_WAIT_MS);
      if (wait > 0) await deps.sleep(wait);
      const result = await send();
      entry.at =
        deps.now() +
        (to.group ? TELEGRAM_GROUP_SEND_GAP_MS : TELEGRAM_PRIVATE_SEND_GAP_MS);
      return result;
    });
    entry.tail = run.then(
      () => {
        entry.pending -= 1;
      },
      () => {
        entry.pending -= 1;
      },
    );
    pacing.set(to.chatId, entry);
    return run;
  }

  return {
    sendMessage: (credential, to, html, replyTo) =>
      paced(to, () =>
        call(credential, 'sendMessage', {
          chat_id: to.chatId,
          text: html,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
          ...(to.topicId === undefined
            ? {}
            : { message_thread_id: to.topicId }),
          ...(replyTo === null
            ? {}
            : {
                reply_parameters: {
                  message_id: replyTo,
                  allow_sending_without_reply: true,
                },
              }),
        }),
      ),
    editMessageText: async (credential, chatId, messageId, html) => {
      const result = await call(credential, 'editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: html,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
      // Repeating an edit with the same text is safe.
      if (!result.ok && result.error === TELEGRAM_ERRORS.notModified)
        return { ok: true, ref: String(messageId) };
      return result;
    },
    sendTyping: (credential, to) =>
      call(credential, 'sendChatAction', {
        chat_id: to.chatId,
        action: 'typing',
        ...(to.topicId === undefined ? {} : { message_thread_id: to.topicId }),
      }),
    chatName: async (credential, chatId) => {
      const answered = await request(credential, 'getChat', {
        chat_id: chatId,
      });
      if (!answered.ok) return null;
      const username = readString(answered.result, 'username');
      if (username !== '') return `@${username}`;
      const firstName = readString(answered.result, 'first_name').trim();
      return firstName === '' ? null : firstName;
    },
    setReaction: (credential, chatId, messageId, emoji) =>
      call(credential, 'setMessageReaction', {
        chat_id: chatId,
        message_id: messageId,
        reaction: emoji === null ? [] : [{ type: 'emoji', emoji }],
      }),
  };
}
