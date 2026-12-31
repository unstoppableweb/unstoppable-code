import 'server-only';
import { SLACK_STATUS_LABEL, statusLineText } from '@/lib/slack/reply-copy';

export function prepareSlackMentionText(
  raw: string,
  botUserId: string,
): string {
  const escaped = botUserId.replace(/[^A-Za-z0-9]/g, (char) => `\\${char}`);
  const botMention = new RegExp(`<@${escaped}(?:\\|[^>]*)?>`, 'g');
  return raw
    .replace(botMention, '')
    .replace(/&(amp|lt|gt);/g, (_match, name: string) =>
      name === 'amp' ? '&' : name === 'lt' ? '<' : '>',
    )
    .trim();
}

export function cardText(base: string, statusLine?: string): string {
  return statusLine === undefined
    ? base
    : `${base}\n\n${statusLineText(statusLine)}`;
}

export function cardBase(slackText: string, edited: boolean): string {
  if (!edited) return slackText;
  const at = slackText.lastIndexOf(`\n\n${SLACK_STATUS_LABEL} `);
  if (at < 0 || slackText.indexOf('\n', at + 2) >= 0) return slackText;
  return slackText.slice(0, at);
}
