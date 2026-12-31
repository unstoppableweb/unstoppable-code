import 'server-only';
import {
  discordConversationReadRequestSchema,
  type DiscordConversationReadResponse,
  type DiscordConversationRefusal,
} from '@canopy/protocol/messaging-channels/discord-conversation';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
} from '@/lib/canopy-api-auth';
import { loggerFor } from '@/lib/logger';
import {
  discordRest,
  isDiscordSnowflake,
  snowflakeField,
  type DiscordFetch,
} from '@/lib/messaging-channels/adapters/discord/rest';
import {
  interactionIdOf,
  isDirectTarget,
  neutralizeMentions,
} from '@/lib/messaging-channels/adapters/discord/text';
import type { ChannelReplyTarget } from '@/lib/messaging-channels/core/contract';
import {
  CHANNEL_LINK_EVALUATION_SELECT,
  evaluateChannelLink,
  signedInChannelGate,
} from '@/lib/messaging-channels/core/link-evaluation';
import { readBoundedRequestText } from '@/lib/read-bounded-request-text';
import { readDiscordConfig } from './config';
import { DISCORD_FIRST_PARTY_CLIENT_ID } from './first-party-client';
import { PRISMA_DISCORD_GUILD_INSTALL_STORE } from './guild-installs';

const log = loggerFor('discord/conversation');

const MAX_BODY_BYTES = 4 * 1024;
const PAGE_SIZE = 30;
const ROW_MAX_AGE_MS = 24 * 60 * 60_000;
export const DISCORD_CONVERSATION_LOOKBACK_MS = 24 * 60 * 60_000;
const DISCORD_EPOCH_MS = BigInt(1_420_070_400_000);

export function discordReadBefore(
  requestBefore: string,
  cursor: string | undefined,
): string | null {
  if (!isDiscordSnowflake(requestBefore)) return null;
  if (cursor === undefined) return requestBefore;
  if (!isDiscordSnowflake(cursor)) return null;
  const at = BigInt(cursor);
  const request = BigInt(requestBefore);
  if (at >= request) return null;
  const requestMs = Number((request >> BigInt(22)) + DISCORD_EPOCH_MS);
  const atMs = Number((at >> BigInt(22)) + DISCORD_EPOCH_MS);
  return requestMs - atMs > DISCORD_CONVERSATION_LOOKBACK_MS ? null : cursor;
}
const TEXT_MAX = 12_000;
const MESSAGE_MAX = 1_000;

const REFUSAL_STATUS: Readonly<Record<DiscordConversationRefusal, number>> = {
  unauthorized: 401,
  invalid_request: 400,
  not_available: 404,
  rate_limited: 429,
  discord_unavailable: 502,
};

type Outcome =
  | { readonly ok: true; readonly value: DiscordConversationReadResponse }
  | { readonly ok: false; readonly refusal: DiscordConversationRefusal };

function refuse(refusal: DiscordConversationRefusal, reason: string): Outcome {
  log.info('discord.conversation.refused', { refusal, reason });
  return { ok: false, refusal };
}

function readPlace(target: ChannelReplyTarget): {
  readonly channel: string;
  readonly before: string;
} {
  const interaction = interactionIdOf(target.messageId);
  const before = interaction ?? target.messageId;
  if (isDirectTarget(target)) return { channel: target.conversationId, before };
  if (
    target.threadId === target.messageId ||
    interactionIdOf(target.threadId) !== null
  )
    return { channel: target.conversationId, before };
  return { channel: target.threadId, before };
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, name)
    : undefined;
}

function lineOf(message: unknown, botUserId: string): string | null {
  const id = snowflakeField(message, 'id');
  if (id === null) return null;
  const author = field(message, 'author');
  const authorId = snowflakeField(author, 'id');
  const globalName = field(author, 'global_name');
  const username = field(author, 'username');
  const who =
    authorId === botUserId
      ? 'You (the bot)'
      : typeof globalName === 'string' && globalName !== ''
        ? globalName
        : typeof username === 'string'
          ? username
          : 'Someone';
  const timestamp = field(message, 'timestamp');
  const when = typeof timestamp === 'string' ? timestamp.slice(0, 16) : '';
  const content = field(message, 'content');
  const attachments = field(message, 'attachments');
  const files = Array.isArray(attachments) ? attachments.length : 0;
  const text =
    typeof content === 'string' && content.trim() !== ''
      ? neutralizeMentions(
          Array.from(content.replace(/\s+/g, ' ').trim())
            .slice(0, MESSAGE_MAX)
            .join(''),
        )
      : files > 0
        ? ''
        : "(text the bot can't read)";
  const fileNote =
    files === 0 ? '' : ` [${files} attachment${files === 1 ? '' : 's'}]`;
  return `[${when}] ${who.replace(/[\r\n]/g, ' ')}: ${text}${fileNote}`;
}

export interface DiscordConversationDeps {
  readonly fetch: DiscordFetch;
  readonly now: () => Date;
}

const DEFAULT_DEPS: DiscordConversationDeps = {
  fetch: (input, init) => fetch(input, init),
  now: () => new Date(),
};

export async function readDiscordConversation(
  userId: number,
  rawBody: unknown,
  deps: DiscordConversationDeps = DEFAULT_DEPS,
): Promise<Outcome> {
  const input = discordConversationReadRequestSchema.safeParse(rawBody);
  if (!input.success) return refuse('invalid_request', 'shape');
  const config = readDiscordConfig();
  if (config === null) return refuse('not_available', 'not_configured');
  const { prisma } = await import('@/lib/prisma');
  const row = await prisma.channelDispatch.findFirst({
    where: { userId, chatId: input.data.chatId, channel: 'discord' },
    orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
  });
  if (row === null || row.userId !== userId)
    return refuse('not_available', 'no_row');
  if (deps.now().getTime() - row.sentAt.getTime() > ROW_MAX_AGE_MS)
    return refuse('not_available', 'stale');
  const link = await prisma.channelAccountLink.findFirst({
    where: {
      id: row.channelAccountLinkId,
      userId,
      channel: 'discord',
      externalUserId: row.senderId,
      unlinkedAt: null,
    },
    select: CHANNEL_LINK_EVALUATION_SELECT,
  });
  if (link === null) return refuse('not_available', 'link_ended');
  const evaluation = await evaluateChannelLink(link, {
    firstPartyClientId: DISCORD_FIRST_PARTY_CLIENT_ID,
    deps: { isGateOnFor: signedInChannelGate },
  });
  if (!evaluation.ok) return refuse('not_available', evaluation.reason);
  if (
    !(await PRISMA_DISCORD_GUILD_INSTALL_STORE.isInstalled(
      config.applicationId,
      row.realm,
    ))
  )
    return refuse('not_available', 'not_installed');
  const place = readPlace({
    conversationId: row.conversationId,
    threadId: row.threadId,
    messageId: row.messageId,
    senderId: row.senderId,
  });
  if (!isDiscordSnowflake(place.channel) || !isDiscordSnowflake(place.before))
    return refuse('not_available', 'address');
  const before = discordReadBefore(place.before, input.data.cursor);
  if (before === null) return refuse('invalid_request', 'cursor_out_of_range');
  const result = await discordRest(deps.fetch, {
    method: 'GET',
    path: `/channels/${place.channel}/messages?limit=${PAGE_SIZE}&before=${before}`,
    auth: { kind: 'bot', token: config.botToken },
  });
  if (!result.ok)
    return result.status === 429
      ? refuse('rate_limited', 'discord_429')
      : refuse('discord_unavailable', result.error);
  const messages = Array.isArray(result.body) ? result.body : [];
  const lines: string[] = [];
  let length = 0;
  for (const message of messages) {
    const line = lineOf(message, config.applicationId);
    if (line === null) continue;
    if (length + line.length > TEXT_MAX) break;
    lines.push(line);
    length += line.length + 1;
  }
  const oldest =
    messages.length === PAGE_SIZE
      ? snowflakeField(messages[messages.length - 1], 'id')
      : null;
  return {
    ok: true,
    value: {
      text:
        lines.length === 0
          ? 'No earlier messages in this conversation.'
          : lines.reverse().join('\n'),
      cursor: oldest,
    },
  };
}

function respond(outcome: Outcome): Response {
  const headers = { 'Cache-Control': 'no-store' };
  if (outcome.ok) return Response.json(outcome.value, { headers });
  return Response.json(
    { error: outcome.refusal, code: outcome.refusal },
    { status: REFUSAL_STATUS[outcome.refusal], headers },
  );
}

export async function handleDiscordConversationRead(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok || isGuestPrincipal(auth.user))
    return respond({ ok: false, refusal: 'unauthorized' });
  let body: unknown;
  try {
    body = JSON.parse(await readBoundedRequestText(request, MAX_BODY_BYTES));
  } catch {
    return respond({ ok: false, refusal: 'invalid_request' });
  }
  return respond(await readDiscordConversation(auth.user.id, body));
}
