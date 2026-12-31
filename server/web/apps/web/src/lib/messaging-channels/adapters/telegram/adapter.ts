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

export const TELEGRAM_PENDING_REACTION = '👀';
export const TELEGRAM_STOPPED_REACTION = '👌';

export const TELEGRAM_LATER_PART_WAIT_MAX_MS = 30_000;
const LATER_PART_RETRIES = 3;

const TELEGRAM_AUTHOR_NAME_MAX = 80;

export interface TelegramAdapterConfig {
  readonly bot: TelegramBotIdentity;
  readonly webhookSecret: string;
  readonly copy: TelegramCopyContext;
  readonly api: TelegramBotApi;
  readonly sleep: (ms: number) => Promise<void>;
}

export function isTelegramGroupChat(chatId: string): boolean {
  return chatId.startsWith('-');
}

function messageNumber(id: string): number | null {
  const value = Number(id);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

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

const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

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

function withAuthorLine(html: string, author: ChannelPostAuthor): string {
  const name = telegramAuthorName(author);
  return name === null ? html : `<b>${name}</b>\n${html}`;
}

export function createTelegramAdapter(
  config: TelegramAdapterConfig,
): ChannelAdapter<TelegramCredential> {
  const { api } = config;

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
      if (!result.ok) break;
    }
    return { ok: true, ref: first };
  }

  function postInConversation(
    credential: TelegramCredential,
    target: ChannelReplyTarget,
    html: string,
  ): Promise<ChannelCallResult> {
    const to = destinationOf(target);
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
        return post(
          credential,
          { chatId: target.senderId, group: false },
          text,
          null,
        );
      },
      postKeyed: (credential, target, text) =>
        postInConversation(credential, target, text),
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
        if (!result.ok && isTelegramPermanent(result.error))
          return { ok: true, ref: null };
        return result;
      },
      endWorking: () => Promise.resolve({ ok: true, ref: null }),
      isUnknownDelivery: isTelegramUnknownDelivery,
      isPermanent: isTelegramPermanent,
      isPermanentEdit: isTelegramPermanent,
      isWorkingUnavailable: () => false,
    },
  };
}
