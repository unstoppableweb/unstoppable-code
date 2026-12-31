import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type {
  ChannelIngress,
  ChannelIngressResult,
  ChannelVerifyResult,
  InboundMessage,
} from '@/lib/messaging-channels/core/contract';

export const TELEGRAM_SECRET_HEADER = 'x-telegram-bot-api-secret-token';

export const TELEGRAM_MAIN_THREAD = 'main';

export interface TelegramBotIdentity {
  readonly botId: string;
  readonly username: string;
}

const EntitySchema = z.looseObject({
  type: z.string(),
  offset: z.number().int().nonnegative(),
  length: z.number().int().nonnegative(),
  user: z.looseObject({ id: z.number().int() }).optional(),
});

const UserSchema = z.looseObject({
  id: z.number().int(),
  is_bot: z.boolean(),
  username: z.string().optional(),
});

const ChatSchema = z.looseObject({
  id: z.number().int(),
  type: z.string(),
  is_forum: z.boolean().optional(),
});

const RepliedSchema = z.looseObject({
  message_id: z.number().int(),
  from: UserSchema.optional(),
});

const MessageSchema = z.looseObject({
  message_id: z.number().int(),
  message_thread_id: z.number().int().optional(),
  is_topic_message: z.boolean().optional(),
  from: UserSchema.optional(),
  sender_chat: z.unknown().optional(),
  date: z.number().int(),
  chat: ChatSchema,
  text: z.string().optional(),
  caption: z.string().optional(),
  entities: z.array(EntitySchema).optional(),
  caption_entities: z.array(EntitySchema).optional(),
  reply_to_message: RepliedSchema.optional(),
  photo: z.array(z.unknown()).optional(),
  document: z.unknown().optional(),
  video: z.unknown().optional(),
  audio: z.unknown().optional(),
  voice: z.unknown().optional(),
  video_note: z.unknown().optional(),
  animation: z.unknown().optional(),
});

const UpdateSchema = z.looseObject({
  update_id: z.number().int().nonnegative(),
  message: MessageSchema.optional(),
});

type TelegramMessage = z.infer<typeof MessageSchema>;
type TelegramEntity = z.infer<typeof EntitySchema>;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function verifyTelegramSecret(
  headers: Headers,
  secret: string,
): ChannelVerifyResult {
  const sent = headers.get(TELEGRAM_SECRET_HEADER);
  if (sent === null || sent === '') return { ok: false, reason: 'no_secret' };
  if (secret === '') return { ok: false, reason: 'not_configured' };
  const equal =
    timingSafeEqual(sha256(sent), sha256(secret)) &&
    sent.length === secret.length;
  return equal ? { ok: true } : { ok: false, reason: 'bad_secret' };
}

function parseUpdate(rawBody: string): z.infer<typeof UpdateSchema> | null {
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const parsed = UpdateSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

function textOf(message: TelegramMessage): {
  readonly text: string;
  readonly entities: readonly TelegramEntity[];
} {
  if (message.text !== undefined)
    return { text: message.text, entities: message.entities ?? [] };
  return {
    text: message.caption ?? '',
    entities: message.caption_entities ?? [],
  };
}

function fileCountOf(message: TelegramMessage): number {
  const media = [
    message.photo,
    message.document,
    message.video,
    message.audio,
    message.voice,
    message.video_note,
    message.animation,
  ];
  return media.some((item) => item !== undefined) ? 1 : 0;
}

function entityText(text: string, entity: TelegramEntity): string {
  return text.slice(entity.offset, entity.offset + entity.length);
}

function addressesBot(
  message: TelegramMessage,
  bot: TelegramBotIdentity,
): boolean {
  const { text, entities } = textOf(message);
  const handle = `@${bot.username}`.toLowerCase();
  for (const entity of entities) {
    if (entity.type === 'mention') {
      if (entityText(text, entity).toLowerCase() === handle) return true;
    } else if (entity.type === 'text_mention') {
      if (String(entity.user?.id) === bot.botId) return true;
    } else if (entity.type === 'bot_command') {
      if (entityText(text, entity).toLowerCase().endsWith(handle)) return true;
    }
  }
  const replied = message.reply_to_message;
  const topicRoot =
    message.is_topic_message === true &&
    replied?.message_id === message.message_thread_id;
  return (
    replied !== undefined &&
    !topicRoot &&
    String(replied.from?.id) === bot.botId
  );
}

function threadOf(message: TelegramMessage): string {
  const topic = message.message_thread_id;
  if (topic === undefined) return TELEGRAM_MAIN_THREAD;
  if (message.chat.type === 'private') return String(topic);
  if (message.chat.is_forum === true && message.is_topic_message === true)
    return String(topic);
  return TELEGRAM_MAIN_THREAD;
}

function personOf(message: TelegramMessage): string | null {
  if (message.sender_chat !== undefined) return null;
  if (message.from === undefined || message.from.is_bot) return null;
  return String(message.from.id);
}

const START_COMMAND = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?\s*$/;

export interface TelegramStart {
  readonly updateId: string;
  readonly chatId: string;
  readonly senderId: string;
  readonly payload: string | null;
}

export function parseTelegramStart(rawBody: string): TelegramStart | null {
  const update = parseUpdate(rawBody);
  const message = update?.message;
  if (update === null || message === undefined) return null;
  if (message.chat.type !== 'private') return null;
  const sender = personOf(message);
  if (sender === null || message.text === undefined) return null;
  const match = START_COMMAND.exec(message.text.trim());
  if (match === null) return null;
  return {
    updateId: String(update.update_id),
    chatId: String(message.chat.id),
    senderId: sender,
    payload: match[1] ?? null,
  };
}

export function parseTelegramUpdate(
  rawBody: string,
  bot: TelegramBotIdentity,
): ChannelIngressResult {
  const update = parseUpdate(rawBody);
  if (update === null) return { kind: 'ignored', reason: 'malformed' };
  const message = update.message;
  if (message === undefined) return { kind: 'ignored', reason: 'not_message' };
  const sender = personOf(message);
  if (sender === null) return { kind: 'ignored', reason: 'not_a_person' };
  const type = message.chat.type;
  let kind: InboundMessage['kind'];
  if (type === 'private') {
    if (parseTelegramStart(rawBody) !== null)
      return { kind: 'ignored', reason: 'start_command' };
    kind = 'direct_message';
  } else if (type === 'group' || type === 'supergroup') {
    if (START_COMMAND.test(textOf(message).text.trim()))
      return { kind: 'ignored', reason: 'start_command' };
    if (!addressesBot(message, bot))
      return { kind: 'ignored', reason: 'not_addressed' };
    kind = 'mention';
  } else {
    return { kind: 'ignored', reason: 'unsupported_chat' };
  }
  const { text } = textOf(message);
  return {
    kind: 'message',
    message: {
      eventKey: String(update.update_id),
      address: {
        channel: 'telegram',
        realm: bot.botId,
        conversationId: String(message.chat.id),
        threadId: threadOf(message),
        senderId: sender,
      },
      messageId: String(message.message_id),
      kind,
      text,
      fileCount: fileCountOf(message),
      sentAt: new Date(message.date * 1_000),
    },
  };
}

export function createTelegramIngress(config: {
  readonly bot: TelegramBotIdentity;
  readonly webhookSecret: string;
}): ChannelIngress {
  return {
    verify: (headers) => verifyTelegramSecret(headers, config.webhookSecret),
    parse: (rawBody) => parseTelegramUpdate(rawBody, config.bot),
  };
}

export function prepareTelegramText(raw: string, username: string): string {
  const escaped = username.replace(/[^A-Za-z0-9_]/g, '');
  if (escaped === '') return raw.trim();
  return raw
    .replace(new RegExp(`(^|\\s)@${escaped}\\b`, 'gi'), '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}
