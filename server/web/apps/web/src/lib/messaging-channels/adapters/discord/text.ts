import { createHash } from 'node:crypto';
import type { ChannelReplyTarget } from '@/lib/messaging-channels/core/contract';
import { isDiscordSnowflake } from './rest';

export const DISCORD_MESSAGE_MAX = 2_000;

export const DISCORD_DM_REALM = 'dm';

const INTERACTION_PREFIX = 'i:';

export function interactionMessageId(interactionId: string): string {
  return `${INTERACTION_PREFIX}${interactionId}`;
}

export function interactionIdOf(messageId: string): string | null {
  if (!messageId.startsWith(INTERACTION_PREFIX)) return null;
  const id = messageId.slice(INTERACTION_PREFIX.length);
  return isDiscordSnowflake(id) ? id : null;
}

export function isDirectTarget(target: ChannelReplyTarget): boolean {
  return target.threadId === target.conversationId;
}

export function needsThread(target: ChannelReplyTarget): boolean {
  return (
    !isDirectTarget(target) &&
    target.threadId === target.messageId &&
    interactionIdOf(target.messageId) === null
  );
}

export function replyChannelOf(target: ChannelReplyTarget): string {
  if (isDirectTarget(target)) return target.conversationId;
  if (interactionIdOf(target.threadId) !== null) return target.conversationId;
  return target.threadId;
}

export function messageChannelOf(target: ChannelReplyTarget): string | null {
  if (interactionIdOf(target.messageId) !== null) return null;
  if (isDirectTarget(target)) return target.conversationId;
  if (target.threadId === target.messageId) return target.conversationId;
  return target.threadId;
}

export function replyReferenceOf(target: ChannelReplyTarget): string | null {
  const channel = messageChannelOf(target);
  return channel !== null && channel === replyChannelOf(target)
    ? target.messageId
    : null;
}

export function discordNonce(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 25);
}

const ZERO_WIDTH_SPACE = '​';

export function escapeDiscordText(value: string): string {
  return neutralizeMentions(value.replace(/([\\`*_~|>#[\]()-])/g, '\\$1'));
}

export function neutralizeMentions(value: string): string {
  return value
    .replace(/<(@[!&]?|#)/g, `<${ZERO_WIDTH_SPACE}$1`)
    .replace(/@(everyone|here)/g, `@${ZERO_WIDTH_SPACE}$1`);
}

function unmaskLinks(value: string): string {
  return value.replace(
    /\[([^\]\n]{0,200})\]\((<?)(https?:\/\/[^\s)>]{1,2000})>?\)/g,
    (_match, text: string, _open: string, url: string) =>
      text.trim() === '' ? `<${url}>` : `${text} (<${url}>)`,
  );
}

export function renderDiscordMarkdown(
  markdown: string,
  budget: number,
): { readonly body: string; readonly truncated: boolean } {
  const safe = neutralizeMentions(unmaskLinks(markdown.trim()));
  if (safe.length <= budget) return { body: safe, truncated: false };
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

export function prepareDiscordText(raw: string, botUserId: string): string {
  if (!isDiscordSnowflake(botUserId)) return raw.trim();
  return raw.replace(new RegExp(`<@!?${botUserId}>`, 'g'), '').trim();
}

export function senderMention(senderId: string): string {
  return isDiscordSnowflake(senderId) ? `<@${senderId}> ` : '';
}
