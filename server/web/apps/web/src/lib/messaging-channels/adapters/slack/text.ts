// ---------------------------------------------------------------------------
// Slack's text rules for the channel core (CAN-9003): what the Orchestrator
// reads from a mention, and how a tracked row's status card is written and
// read back. The Slack workers re-export these under their old names.
// ---------------------------------------------------------------------------

import 'server-only';
import { SLACK_STATUS_LABEL, statusLineText } from '@/lib/slack/reply-copy';

/**
 * The text sent to the Orchestrator: every mention of the bot removed (both
 * `<@BOT>` and `<@BOT|label>`), then Slack's three entities decoded in one
 * pass so nothing is decoded twice, then trimmed. Other mentions and links
 * stay as Slack sent them.
 */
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

/** The card text: the base, a blank line, then the labelled status line. */
export function cardText(base: string, statusLine?: string): string {
  return statusLine === undefined
    ? base
    : `${base}\n\n${statusLineText(statusLine)}`;
}

/**
 * The card's base from Slack's copy of it. Once the card was edited, its
 * last paragraph is the status line this worker added: one line after a
 * blank line, starting with the label. Before the first edit the whole text
 * is the base, so a reply that ends in a similar line is never cut.
 */
export function cardBase(slackText: string, edited: boolean): string {
  if (!edited) return slackText;
  const at = slackText.lastIndexOf(`\n\n${SLACK_STATUS_LABEL} `);
  if (at < 0 || slackText.indexOf('\n', at + 2) >= 0) return slackText;
  return slackText.slice(0, at);
}
