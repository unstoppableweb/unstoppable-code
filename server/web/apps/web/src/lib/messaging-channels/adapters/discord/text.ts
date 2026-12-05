// ---------------------------------------------------------------------------
// Discord's text and address rules for the channel core (CAN-9007).
//
// Addresses. The adapter writes every message's address and is the only
// reader of what it encodes:
// - a mention in a server channel C, message M: conversation C, thread M
//   (the reply opens a thread on M, and a thread started from a message
//   shares its id), message M;
// - a mention inside a thread T of channel C: conversation C, thread T;
// - a DM in DM channel D: conversation D, thread D (DMs have no threads, so
//   one DM is one tab and replies go in the DM itself);
// - an `/ask` interaction I: message `i:I`; thread `i:I` at a channel's top
//   level, the thread T inside a thread, or D in a DM.
//
// Text. Model Markdown is mostly Discord Markdown already, so rendering only
// takes away what could act on someone else: mentions of people, roles,
// channels and @everyone are broken up, and masked links are written out so
// a link can't pretend to go somewhere else. Every post also sends
// `allowed_mentions` with nothing to parse, so nothing pings by accident.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import type { ChannelReplyTarget } from '@/lib/messaging-channels/core/contract';
import { isDiscordSnowflake } from './rest';

/** Discord's message length limit, in characters. */
export const DISCORD_MESSAGE_MAX = 2_000;

/** The realm of a DM: Discord DMs belong to no server. */
export const DISCORD_DM_REALM = 'dm';

/** The prefix of an interaction's message id. */
const INTERACTION_PREFIX = 'i:';

export function interactionMessageId(interactionId: string): string {
  return `${INTERACTION_PREFIX}${interactionId}`;
}

/** The interaction id behind a message id, or null for a real message. */
export function interactionIdOf(messageId: string): string | null {
  if (!messageId.startsWith(INTERACTION_PREFIX)) return null;
  const id = messageId.slice(INTERACTION_PREFIX.length);
  return isDiscordSnowflake(id) ? id : null;
}

/** Whether the target is a DM: its thread is the DM channel itself. */
export function isDirectTarget(target: ChannelReplyTarget): boolean {
  return target.threadId === target.conversationId;
}

/**
 * Whether the reply opens a thread on the person's message: a mention at a
 * server channel's top level.
 */
export function needsThread(target: ChannelReplyTarget): boolean {
  return (
    !isDirectTarget(target) &&
    target.threadId === target.messageId &&
    interactionIdOf(target.messageId) === null
  );
}

/** The channel the bot's posts for this target go in. */
export function replyChannelOf(target: ChannelReplyTarget): string {
  if (isDirectTarget(target)) return target.conversationId;
  if (interactionIdOf(target.threadId) !== null) return target.conversationId;
  return target.threadId;
}

/**
 * The channel the person's own message is in, for reactions and replies;
 * null for an interaction, which has no message.
 */
export function messageChannelOf(target: ChannelReplyTarget): string | null {
  if (interactionIdOf(target.messageId) !== null) return null;
  if (isDirectTarget(target)) return target.conversationId;
  if (target.threadId === target.messageId) return target.conversationId;
  return target.threadId;
}

/**
 * Whether a post can quote the person's message as a reply: only inside the
 * same channel (a DM, or a mention inside a thread).
 */
export function replyReferenceOf(target: ChannelReplyTarget): string | null {
  const channel = messageChannelOf(target);
  return channel !== null && channel === replyChannelOf(target)
    ? target.messageId
    : null;
}

/**
 * The nonce a keyed post is sent with: the same key always gives the same
 * nonce, and Discord returns the message it already created for a repeated
 * nonce instead of posting twice (`enforce_nonce`). At most 25 characters.
 */
export function discordNonce(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 25);
}

const ZERO_WIDTH_SPACE = '​';

/**
 * Text from outside the adapter (a product or computer name, a task title)
 * as plain Discord text: Markdown characters escaped and mentions broken up.
 */
export function escapeDiscordText(value: string): string {
  return neutralizeMentions(value.replace(/([\\`*_~|>#[\]()-])/g, '\\$1'));
}

/** Breaks up every mention form so none renders or pings. */
export function neutralizeMentions(value: string): string {
  return value
    .replace(/<(@[!&]?|#)/g, `<${ZERO_WIDTH_SPACE}$1`)
    .replace(/@(everyone|here)/g, `@${ZERO_WIDTH_SPACE}$1`);
}

/** Masked links written out: `[text](url)` becomes `text (<url>)`. */
function unmaskLinks(value: string): string {
  return value.replace(
    /\[([^\]\n]{0,200})\]\((<?)(https?:\/\/[^\s)>]{1,2000})>?\)/g,
    (_match, text: string, _open: string, url: string) =>
      text.trim() === '' ? `<${url}>` : `${text} (<${url}>)`,
  );
}

/**
 * Model Markdown for Discord, cut to `budget` characters on a line or word
 * boundary. A cut inside a code block closes it.
 */
export function renderDiscordMarkdown(
  markdown: string,
  budget: number,
): { readonly body: string; readonly truncated: boolean } {
  const safe = neutralizeMentions(unmaskLinks(markdown.trim()));
  if (safe.length <= budget) return { body: safe, truncated: false };
  // Room for a closing fence.
  const room = Math.max(0, budget - 4);
  let cut = safe.slice(0, room);
  const lineBreak = cut.lastIndexOf('\n');
  const space = cut.lastIndexOf(' ');
  const boundary =
    lineBreak > room * 0.6 ? lineBreak : space > room * 0.6 ? space : -1;
  if (boundary > 0) cut = cut.slice(0, boundary);
  cut = cut.trimEnd();
  const fences = cut.match(/```/g)?.length ?? 0;
  if (fences % 2 === 1) cut = `${cut}\n\`\`\``;
  return { body: cut, truncated: true };
}

/**
 * The text the Orchestrator reads: every mention of the bot (`<@BOT>` and
 * the older `<@!BOT>`) removed and trimmed. Other text stays as sent.
 */
export function prepareDiscordText(raw: string, botUserId: string): string {
  if (!isDiscordSnowflake(botUserId)) return raw.trim();
  return raw.replace(new RegExp(`<@!?${botUserId}>`, 'g'), '').trim();
}

/** The sender's mention with its trailing space; '' unless a snowflake. */
export function senderMention(senderId: string): string {
  return isDiscordSnowflake(senderId) ? `<@${senderId}> ` : '';
}
