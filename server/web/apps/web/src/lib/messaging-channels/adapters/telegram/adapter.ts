// ---------------------------------------------------------------------------
// The Telegram adapter (CAN-9005): the one hosted Telegram bot as a channel
// of the shared core. It verifies and parses the bot's webhook, words the
// copy, renders replies as Telegram HTML split at 4,096 characters, and makes
// the Bot API calls that post, show "working" and mark a message seen.
//
// What Telegram can't do, and what the adapter does instead:
// - no message only one person sees: a status or setup notice for a group
//   mention goes to the sender's private chat with the bot, never into the
//   group. A sender who never started the bot gets nothing (Telegram refuses
//   the private message), and nothing reaches any computer either way;
// - no read-back: a bot can't read messages, its own included, so a keyed
//   read never finds a post and the core sends again after a post whose
//   delivery is unknown. That can repeat a message once; it never loses one;
// - typing lasts five seconds: the 👀 reaction is the mark that stays while
//   the computer works, as on Slack, and it's cleared after the reply.
//
// A reply from a named Bot (CAN-10496) starts with the Bot's name in bold:
// the first message of the post, and every edit of it, since the one hosted bot can't post
// as another identity. An Orchestrator reply carries no line.
//
// A long reply is several messages. Once its first part is delivered it is
// never sent again: a short rate limit on a later part is waited out, and
// any other failure ends the post as delivered, cut short (the rest stays in
// the app on the computer), rather than repeating what was already posted.
// ---------------------------------------------------------------------------

import {
  CHANNEL_RATE_LIMITED,
  type ChannelAdapter,
  type ChannelCallResult,
  type ChannelPostAuthor,
  type ChannelReplyTarget,
} from '@/lib/messaging-channels/core/contract';
import {
  TELEGRAM_ERRORS,
  isTelegramPermanent,
  isTelegramUnknownDelivery,
  telegramFailureClass,
  type TelegramBotApi,
  type TelegramCredential,
  type TelegramDestination,
} from './bot-api';
import {
  TELEGRAM_CHANNEL_CAPABILITIES,
  TELEGRAM_CHANNEL_LINK_FLOW,
  TELEGRAM_MESSAGE_MAX,
} from './capabilities';
import { createTelegramCopy, type TelegramCopyContext } from './copy';
import { escapeTelegramHtml, splitTelegramHtml } from './format';
import {
  TELEGRAM_MAIN_THREAD,
  createTelegramIngress,
  prepareTelegramText,
  type TelegramBotIdentity,
} from './update';

/** The reaction that marks a message seen while the computer works. */
export const TELEGRAM_PENDING_REACTION = '👀';
/** The reaction that acknowledges a stop. */
export const TELEGRAM_STOPPED_REACTION = '👌';

/** The longest rate-limit wait for a later part of a long reply. */
export const TELEGRAM_LATER_PART_WAIT_MAX_MS = 30_000;
/** How many times a later part is tried again after a rate limit. */
const LATER_PART_RETRIES = 3;

/** The longest Bot name a reply's name line shows, in code points. */
const TELEGRAM_AUTHOR_NAME_MAX = 80;

export interface TelegramAdapterConfig {
  readonly bot: TelegramBotIdentity;
  readonly webhookSecret: string;
  readonly copy: TelegramCopyContext;
  readonly api: TelegramBotApi;
  /** Waits out a later part's rate limit. */
  readonly sleep: (ms: number) => Promise<void>;
}

/** Group and supergroup ids are negative; a private chat's is the person's. */
export function isTelegramGroupChat(chatId: string): boolean {
  return chatId.startsWith('-');
}

function messageNumber(id: string): number | null {
  const value = Number(id);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Where a post about the person's message goes: their chat and topic. */
function destinationOf(target: ChannelReplyTarget): TelegramDestination {
  const topic =
    target.threadId === TELEGRAM_MAIN_THREAD
      ? null
      : messageNumber(target.threadId);
  return {
    chatId: target.conversationId,
    group: isTelegramGroupChat(target.conversationId),
    ...(topic === null ? {} : { topicId: topic }),
  };
}

/** Bidi marks, embeddings, overrides and isolates: never reorder a reply. */
const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
/** A name shows only with a visible character, not just zero-width ones. */
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

/**
 * A named Bot's name as one escaped line of Telegram HTML; null for the
 * Orchestrator or a Bot whose name shows nothing. Bidi controls are dropped and
 * whitespace and control characters become one space, so a name can't add
 * lines or reorder the reply, and it's cut by code points so a surrogate
 * pair is never cut in half.
 */
function telegramAuthorName(author: ChannelPostAuthor): string | null {
  if (author.agent.kind !== 'bot') return null;
  const name = Array.from(
    author.agent.name
      .replace(BIDI_CONTROLS, '')
      .replace(/[\s\p{Cc}]+/gu, ' ')
      .trim(),
  )
    .slice(0, TELEGRAM_AUTHOR_NAME_MAX)
    .join('')
    .trim();
  return VISIBLE.test(name) ? escapeTelegramHtml(name) : null;
}

/** A reply's HTML with a named Bot's bold name line first; else unchanged. */
function withAuthorLine(html: string, author: ChannelPostAuthor): string {
  const name = telegramAuthorName(author);
  return name === null ? html : `<b>${name}</b>\n${html}`;
}

export function createTelegramAdapter(
  config: TelegramAdapterConfig,
): ChannelAdapter<TelegramCredential> {
  const { api } = config;

  /**
   * Posts `html` as one or more messages; the first answers the person's
   * message in a group. Answers the first part's id.
   */
  async function post(
    credential: TelegramCredential,
    to: TelegramDestination,
    html: string,
    replyTo: number | null,
  ): Promise<ChannelCallResult> {
    const parts = splitTelegramHtml(html, TELEGRAM_MESSAGE_MAX);
    if (parts.length === 0) return { ok: true, ref: null };
    let first: string | null = null;
    for (const [index, part] of parts.entries()) {
      const send = (): Promise<ChannelCallResult> =>
        api.sendMessage(credential, to, part, index === 0 ? replyTo : null);
      let result = await send();
      if (index === 0) {
        // Nothing is out yet: the core decides about retrying the post.
        if (!result.ok) return result;
        first = result.ref;
        continue;
      }
      for (
        let retry = 0;
        retry < LATER_PART_RETRIES &&
        !result.ok &&
        result.error === CHANNEL_RATE_LIMITED &&
        result.retryAfterMs !== undefined &&
        result.retryAfterMs <= TELEGRAM_LATER_PART_WAIT_MAX_MS;
        retry += 1
      ) {
        await config.sleep(result.retryAfterMs);
        result = await send();
      }
      // The first part is out: never send it again. Cut the reply short.
      if (!result.ok) break;
    }
    return { ok: true, ref: first };
  }

  /** A visible post about the person's message, in its chat and topic. */
  function postInConversation(
    credential: TelegramCredential,
    target: ChannelReplyTarget,
    html: string,
  ): Promise<ChannelCallResult> {
    const to = destinationOf(target);
    // In a group, answer the message so the reply reads as theirs.
    const replyTo = to.group ? messageNumber(target.messageId) : null;
    return post(credential, to, html, replyTo);
  }

  function react(
    credential: TelegramCredential,
    target: ChannelReplyTarget,
    emoji: string | null,
  ): Promise<ChannelCallResult> {
    const messageId = messageNumber(target.messageId);
    if (messageId === null)
      return Promise.resolve({ ok: false, error: TELEGRAM_ERRORS.badRequest });
    return api.setReaction(credential, target.conversationId, messageId, emoji);
  }

  return {
    id: 'telegram',
    capabilities: TELEGRAM_CHANNEL_CAPABILITIES,
    linking: TELEGRAM_CHANNEL_LINK_FLOW,
    ingress: createTelegramIngress({
      bot: config.bot,
      webhookSecret: config.webhookSecret,
    }),
    prepareText: (raw, credential) =>
      prepareTelegramText(raw, credential.username),
    copy: createTelegramCopy(config.copy),
    dispatch: {
      postPrivate: (credential, target, text, surface) => {
        if (surface === 'dm')
          return postInConversation(credential, target, text);
        // Never into the group: the sender's own private chat with the bot.
        return post(
          credential,
          { chatId: target.senderId, group: false },
          text,
          null,
        );
      },
      postKeyed: (credential, target, text) =>
        postInConversation(credential, target, text),
      // A bot can't read messages back.
      findKeyed: () => Promise.resolve('not_found'),
      mark: (credential, target, mark) =>
        react(
          credential,
          target,
          mark === 'pending'
            ? TELEGRAM_PENDING_REACTION
            : TELEGRAM_STOPPED_REACTION,
        ),
      setWorking: (credential, target) =>
        api.sendTyping(credential, destinationOf(target)),
      classifyFailure: telegramFailureClass,
      isWorkingUnavailable: () => false,
    },
    reply: {
      postKeyed: (credential, target, text, _key, author) =>
        postInConversation(credential, target, withAuthorLine(text, author)),
      findPosted: () => Promise.resolve({ found: false }),
      editPosted: (credential, target, ref, text, author) => {
        const messageId = messageNumber(ref);
        if (messageId === null)
          return Promise.resolve({
            ok: false,
            error: TELEGRAM_ERRORS.badRequest,
          });
        return api.editMessageText(
          credential,
          target.conversationId,
          messageId,
          withAuthorLine(text, author),
        );
      },
      clearPending: async (credential, target) => {
        const result = await react(credential, target, null);
        // A message that's gone has no mark to clear.
        if (!result.ok && isTelegramPermanent(result.error))
          return { ok: true, ref: null };
        return result;
      },
      // Typing ends on its own within five seconds.
      endWorking: () => Promise.resolve({ ok: true, ref: null }),
      isUnknownDelivery: isTelegramUnknownDelivery,
      isPermanent: isTelegramPermanent,
      isPermanentEdit: isTelegramPermanent,
      isWorkingUnavailable: () => false,
    },
  };
}
